import { randomUUID } from "node:crypto";
import { logger as rootLogger } from "../../infrastructure/logger.ts";
import { mediaUploadsTotal } from "../../infrastructure/metrics.ts";
import type { MediaAsset, mediaAssetsRepository } from "./media-assets.repository.ts";
import type { StoredPart, UploadStorage } from "./upload-storage.ts";

// V2 upload orchestration (decisions V2-a…e, docs/learning/current-phase.md). The browser PUTs
// part bytes straight to object storage with presigned URLs; this service only opens, inspects,
// completes and aborts multipart uploads and keeps media_assets in step.
//
// Ordering and crash windows (no distributed transaction between PostgreSQL and S3):
// - start: CreateMultipartUpload BEFORE the INSERT (the row needs upload_id). A crash or a lost
//   race in between leaves an empty S3 upload with no row → MinIO's stale-upload expiry.
// - complete: CompleteMultipartUpload BEFORE the status update. A crash in between leaves the
//   object in place and the row `uploading`; the next complete finds no upload, sees the object
//   with the declared size (HEAD) and finishes the row — the retry converges.

const logger = rootLogger.child({ component: "media-uploads" });

/** V2-e: fixed part size; 2 GiB → 128 parts. S3 needs ≥ 5 MiB for all but the last part. */
export const UPLOAD_PART_SIZE_BYTES = 16 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
export const PART_URL_TTL_SECONDS = 15 * 60;
export const MAX_PART_URLS_PER_REQUEST = 50;
export const UPLOAD_CONTENT_TYPES = ["video/mp4", "video/quicktime", "video/webm"] as const;
export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];

export function partCountFor(sizeBytes: number, partSizeBytes: number): number {
  return Math.ceil(sizeBytes / partSizeBytes);
}

export function sourceKeyFor(assetId: string): string {
  return `uploads/${assetId}/source`;
}

export interface UploadView {
  assetId: string;
  movieId: string;
  status: MediaAsset["status"];
  sizeBytes: number;
  contentType: string;
  partSizeBytes: number;
  partCount: number;
}

export interface UploadStatusView extends UploadView {
  /** Parts already stored (only while uploading): the client uploads the rest. */
  uploadedParts: { partNumber: number; sizeBytes: number }[];
}

export type StartResult =
  | { kind: "started" | "resumed"; upload: UploadView }
  | { kind: "conflict"; upload: UploadView }
  | { kind: "movie_not_found" };

export type CompleteResult =
  | { kind: "completed"; upload: UploadView }
  | { kind: "incomplete"; missingParts: number[]; badParts: number[] }
  | { kind: "not_found" }
  | { kind: "not_active"; upload: UploadView }
  | { kind: "lost"; upload: UploadView };

type Repo = typeof mediaAssetsRepository;

export function view(asset: MediaAsset): UploadView {
  return {
    assetId: asset.id,
    movieId: asset.movieId,
    status: asset.status,
    sizeBytes: asset.sizeBytes,
    contentType: asset.contentType,
    partSizeBytes: asset.partSizeBytes,
    partCount: partCountFor(asset.sizeBytes, asset.partSizeBytes),
  };
}

/**
 * Which parts are missing or wrong-sized: every part but the last must be exactly partSize, the
 * last the remainder; numbers 1..N with nothing beyond N (an extra part would change the object).
 */
export function checkParts(
  asset: Pick<MediaAsset, "sizeBytes" | "partSizeBytes">,
  parts: readonly StoredPart[],
): { missingParts: number[]; badParts: number[] } {
  const count = partCountFor(asset.sizeBytes, asset.partSizeBytes);
  const byNumber = new Map(parts.map((p) => [p.partNumber, p]));
  const missingParts: number[] = [];
  const badParts: number[] = [];
  for (let n = 1; n <= count; n++) {
    const part = byNumber.get(n);
    const expected = n < count ? asset.partSizeBytes : asset.sizeBytes - asset.partSizeBytes * (count - 1);
    if (part === undefined) missingParts.push(n);
    else if (part.sizeBytes !== expected) badParts.push(n);
  }
  for (const part of parts) if (part.partNumber > count) badParts.push(part.partNumber);
  return { missingParts, badParts };
}

export class UploadService {
  private readonly storage: UploadStorage;
  private readonly repo: Repo;
  private readonly newId: () => string;

  constructor(storage: UploadStorage, repo: Repo, newId: () => string = randomUUID) {
    this.storage = storage;
    this.repo = repo;
    this.newId = newId;
  }

  /**
   * One open upload per movie (V2 plan): the same file again (size + type) resumes it — a reload,
   * a second tab, a double click; a different file is a conflict the client resolves by aborting.
   */
  async start(
    movieId: string,
    userId: string,
    file: { sizeBytes: number; contentType: UploadContentType },
  ): Promise<StartResult> {
    const active = await this.repo.getActiveForMovie(movieId);
    if (active !== null) return this.sameFileOrConflict(active, file);

    const id = this.newId();
    const sourceKey = sourceKeyFor(id);
    const uploadId = await this.storage.createUpload(sourceKey, file.contentType);
    const inserted = await this.repo.insertUploading({
      id,
      movieId,
      createdBy: userId,
      sourceKey,
      uploadId,
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
      partSizeBytes: UPLOAD_PART_SIZE_BYTES,
    });

    if (inserted.kind === "inserted") {
      mediaUploadsTotal.inc({ event: "started" });
      return { kind: "started", upload: view(inserted.asset) };
    }
    // Ours is not needed: free it now instead of waiting for the stale-upload expiry.
    await this.abortQuietly(sourceKey, uploadId);
    if (inserted.kind === "movie_not_found") return { kind: "movie_not_found" };

    const winner = await this.repo.getActiveForMovie(movieId);
    if (winner === null) {
      // The winner completed/aborted in between: rare; the client simply starts again.
      throw new Error("concurrent upload start: active upload vanished");
    }
    return this.sameFileOrConflict(winner, file);
  }

  async partUrls(
    asset: MediaAsset,
    partNumbers: readonly number[],
  ): Promise<{ partNumber: number; url: string }[] | "not_active" | "out_of_range"> {
    if (asset.status !== "uploading" || asset.uploadId === null) return "not_active";
    const count = partCountFor(asset.sizeBytes, asset.partSizeBytes);
    if (partNumbers.some((n) => n < 1 || n > count)) return "out_of_range";
    const uploadId = asset.uploadId;
    return Promise.all(
      partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storage.presignPart(asset.sourceKey, uploadId, partNumber, PART_URL_TTL_SECONDS),
      })),
    );
  }

  async status(asset: MediaAsset): Promise<UploadStatusView> {
    if (asset.status !== "uploading" || asset.uploadId === null) {
      return { ...view(asset), uploadedParts: [] };
    }
    const parts = (await this.storage.listParts(asset.sourceKey, asset.uploadId)) ?? [];
    return {
      ...view(asset),
      uploadedParts: parts.map((p) => ({ partNumber: p.partNumber, sizeBytes: p.sizeBytes })),
    };
  }

  /** V2-b: the parts come from object storage (ListParts), never from the client. */
  async complete(assetId: string): Promise<CompleteResult> {
    const asset = await this.repo.get(assetId);
    if (asset === null) return { kind: "not_found" };
    if (asset.status === "uploaded") return { kind: "completed", upload: view(asset) }; // idempotent
    if (asset.status !== "uploading" || asset.uploadId === null) {
      return { kind: "not_active", upload: view(asset) };
    }

    const parts = await this.storage.listParts(asset.sourceKey, asset.uploadId);
    if (parts === null) return this.recoverVanishedUpload(asset);

    const { missingParts, badParts } = checkParts(asset, parts);
    if (missingParts.length > 0 || badParts.length > 0) {
      mediaUploadsTotal.inc({ event: "incomplete" });
      return { kind: "incomplete", missingParts, badParts };
    }

    await this.storage.complete(asset.sourceKey, asset.uploadId, parts);
    return this.finish(asset);
  }

  /** Idempotent. True when the row is (now) aborted; false when it had already been uploaded. */
  async abort(asset: MediaAsset): Promise<"aborted" | "already_uploaded"> {
    if (asset.status === "uploaded") return "already_uploaded";
    if (asset.status === "uploading" && asset.uploadId !== null) {
      await this.storage.abort(asset.sourceKey, asset.uploadId);
      if (await this.repo.markEnded(asset.id, "aborted")) mediaUploadsTotal.inc({ event: "aborted" });
      else {
        // Lost a race with complete: report the real state.
        const now = await this.repo.get(asset.id);
        if (now?.status === "uploaded") return "already_uploaded";
      }
    }
    return "aborted";
  }

  private async finish(asset: MediaAsset): Promise<CompleteResult> {
    // Defence in depth: the stored object must have exactly the declared size.
    const size = await this.storage.headSize(asset.sourceKey);
    if (size !== asset.sizeBytes) {
      logger.error({ assetId: asset.id, expected: asset.sizeBytes, actual: size }, "Uploaded object size mismatch");
      await this.repo.markEnded(asset.id, "failed");
      return { kind: "lost", upload: { ...view(asset), status: "failed" } };
    }
    if (await this.repo.markUploaded(asset)) mediaUploadsTotal.inc({ event: "completed" });
    const now = await this.repo.get(asset.id);
    if (now === null) return { kind: "not_found" }; // movie deleted meanwhile (cascade)
    return now.status === "uploaded"
      ? { kind: "completed", upload: view(now) }
      : { kind: "not_active", upload: view(now) };
  }

  /**
   * No multipart upload any more: either a previous complete succeeded in S3 and crashed before
   * the DB update (the object exists with the declared size → finish), or the upload was aborted
   * or expired in S3 (no object → the row can never complete → failed).
   */
  private async recoverVanishedUpload(asset: MediaAsset): Promise<CompleteResult> {
    const size = await this.storage.headSize(asset.sourceKey);
    if (size === asset.sizeBytes) return this.finish(asset);
    mediaUploadsTotal.inc({ event: "lost" });
    await this.repo.markEnded(asset.id, "failed");
    return { kind: "lost", upload: { ...view(asset), status: "failed" } };
  }

  private sameFileOrConflict(
    active: MediaAsset,
    file: { sizeBytes: number; contentType: string },
  ): StartResult {
    if (active.sizeBytes === file.sizeBytes && active.contentType === file.contentType) {
      mediaUploadsTotal.inc({ event: "resumed" });
      return { kind: "resumed", upload: view(active) };
    }
    return { kind: "conflict", upload: view(active) };
  }

  private async abortQuietly(key: string, uploadId: string): Promise<void> {
    try {
      await this.storage.abort(key, uploadId);
    } catch (error) {
      logger.warn({ err: error }, "Abort of a redundant multipart upload failed (stale-upload expiry will remove it)");
    }
  }
}
