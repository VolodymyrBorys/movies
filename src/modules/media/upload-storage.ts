import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
  type Part,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { MediaConfig, MediaUploadConfig } from "../../config/media.ts";
import { mediaStorageRequestDuration } from "../../infrastructure/metrics.ts";

// V2 object-storage calls for uploads, as the writer identity. Two clients, same credentials:
// - `api`: the API's own calls (create/list/complete/abort/HEAD) to MEDIA_S3_ENDPOINT — real
//   network, bounded by timeouts and a small retry budget;
// - `presign`: signs part URLs for the BROWSER's origin (MEDIA_PUBLIC_ENDPOINT, proxied to MinIO);
//   local computation only. SigV4 signs Host, so the two endpoints must not be mixed up.

export const MEDIA_STORAGE_OPERATIONS = ["create", "list_parts", "complete", "abort", "head"] as const;
export type MediaStorageOperation = (typeof MEDIA_STORAGE_OPERATIONS)[number];

export interface StoredPart {
  partNumber: number;
  sizeBytes: number;
  etag: string;
}

/** Object storage unreachable / timed out / 5xx after the SDK's retries. → 503. */
export class MediaStorageUnavailableError extends Error {
  readonly operation: MediaStorageOperation;

  constructor(operation: MediaStorageOperation, options: { cause: unknown }) {
    super(`Object storage unavailable (${operation})`, options);
    this.name = "MediaStorageUnavailableError";
    this.operation = operation;
  }
}

export interface UploadStorage {
  /** S3 CreateMultipartUpload → uploadId. */
  createUpload(key: string, contentType: string): Promise<string>;
  presignPart(key: string, uploadId: string, partNumber: number, ttlSeconds: number): Promise<string>;
  /** All uploaded parts in order; null = the upload no longer exists (completed or aborted). */
  listParts(key: string, uploadId: string): Promise<StoredPart[] | null>;
  complete(key: string, uploadId: string, parts: readonly StoredPart[]): Promise<void>;
  /** Idempotent: an unknown upload is fine. */
  abort(key: string, uploadId: string): Promise<void>;
  /** Object size, or null when there is no object. */
  headSize(key: string): Promise<number | null>;
}

/** S3 error by name or status, without trusting the SDK's class hierarchy across versions. */
function s3ErrorIs(error: unknown, names: readonly string[], status?: number): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? error.name : undefined;
  const httpStatus =
    "$metadata" in error && typeof error.$metadata === "object" && error.$metadata !== null
      ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
      : undefined;
  return (typeof name === "string" && names.includes(name)) || (status !== undefined && httpStatus === status);
}

/**
 * Only availability failures become 503; an S3 answer such as AccessDenied (wrong writer policy)
 * stays an error (500) — retrying it would not help and hiding it as "unavailable" misleads.
 */
function isUnavailable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const status =
    "$metadata" in error && typeof error.$metadata === "object" && error.$metadata !== null
      ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
      : undefined;
  if (status !== undefined) return status >= 500;
  // No HTTP response at all: connection refused/reset, DNS, timeout.
  const name = "name" in error ? error.name : undefined;
  const code = "code" in error ? error.code : undefined;
  return (
    name === "TimeoutError" ||
    name === "RequestTimeout" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN"
  );
}

async function timed<T>(operation: MediaStorageOperation, fn: () => Promise<T>): Promise<T> {
  const end = mediaStorageRequestDuration.startTimer({ operation });
  try {
    const result = await fn();
    end({ outcome: "ok" });
    return result;
  } catch (error) {
    if (isUnavailable(error)) {
      end({ outcome: "unavailable" });
      throw new MediaStorageUnavailableError(operation, { cause: error });
    }
    end({ outcome: "error" });
    throw error;
  }
}

export function createUploadStorage(media: MediaConfig, uploads: MediaUploadConfig): UploadStorage {
  const credentials = {
    accessKeyId: uploads.writerAccessKeyId,
    secretAccessKey: uploads.writerSecretAccessKey,
  };
  const common = {
    region: media.region,
    forcePathStyle: true,
    credentials,
    // See playback-url.ts: no flexible-checksum headers in presigned URLs or part uploads.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  } as const;

  const api = new S3Client({
    ...common,
    endpoint: uploads.s3Endpoint,
    // 1 try + 2 retries (SDK backoff with jitter). CreateMultipartUpload is not idempotent: a
    // retried create can leave an extra empty upload behind — removed by MinIO's stale-upload
    // expiry (24 h default), never visible to users (it has no row).
    maxAttempts: 3,
    requestHandler: { connectionTimeout: 2_000, requestTimeout: 5_000 },
  });
  const presign = new S3Client({ ...common, endpoint: media.publicEndpoint });
  const Bucket = media.bucket;

  return {
    createUpload: (key, contentType) =>
      timed("create", async () => {
        const out = await api.send(
          new CreateMultipartUploadCommand({ Bucket, Key: key, ContentType: contentType }),
        );
        if (out.UploadId === undefined) throw new Error("CreateMultipartUpload returned no UploadId");
        return out.UploadId;
      }),

    presignPart: (key, uploadId, partNumber, ttlSeconds) =>
      // The signature covers uploadId and partNumber: the URL writes exactly this one part.
      getSignedUrl(
        presign,
        new UploadPartCommand({ Bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
        { expiresIn: ttlSeconds },
      ),

    listParts: (key, uploadId) =>
      timed("list_parts", async () => {
        const parts: StoredPart[] = [];
        let marker: string | undefined;
        try {
          for (;;) {
            const out = await api.send(
              new ListPartsCommand({
                Bucket,
                Key: key,
                UploadId: uploadId,
                MaxParts: 1000,
                ...(marker === undefined ? {} : { PartNumberMarker: marker }),
              }),
            );
            for (const part of out.Parts ?? []) {
              if (part.PartNumber === undefined || part.Size === undefined || part.ETag === undefined) {
                throw new Error("ListParts returned an incomplete part");
              }
              parts.push({ partNumber: part.PartNumber, sizeBytes: part.Size, etag: part.ETag });
            }
            if (out.IsTruncated !== true || out.NextPartNumberMarker === undefined) break;
            marker = out.NextPartNumberMarker;
          }
        } catch (error) {
          if (s3ErrorIs(error, ["NoSuchUpload"])) return null;
          throw error;
        }
        return parts.sort((a, b) => a.partNumber - b.partNumber);
      }),

    complete: (key, uploadId, parts) =>
      timed("complete", async () => {
        const Parts: Part[] = parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag }));
        await api.send(
          new CompleteMultipartUploadCommand({
            Bucket,
            Key: key,
            UploadId: uploadId,
            MultipartUpload: { Parts },
          }),
        );
      }),

    abort: (key, uploadId) =>
      timed("abort", async () => {
        try {
          await api.send(new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId: uploadId }));
        } catch (error) {
          if (s3ErrorIs(error, ["NoSuchUpload"])) return;
          throw error;
        }
      }),

    headSize: (key) =>
      timed("head", async () => {
        try {
          const out = await api.send(new HeadObjectCommand({ Bucket, Key: key }));
          return out.ContentLength ?? null;
        } catch (error) {
          if (s3ErrorIs(error, ["NotFound", "NoSuchKey"], 404)) return null;
          throw error;
        }
      }),
  };
}
