import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { MediaConfig } from "../../config/media.ts";

// V1 playback: a SigV4 presigned GET for one object, computed locally — no request to object
// storage (the API stays up when MinIO is down; the browser finds out with its own request).
//
// The URL is a bearer credential until it expires: anyone holding it can GET exactly this
// object (Range included) as the reader identity. Never log it, never cache the response.
//
// Shape: <publicEndpoint>/<bucket>/<key>?X-Amz-Algorithm=…&X-Amz-Credential=…&X-Amz-Date=…
//        &X-Amz-Expires=<ttl>&X-Amz-SignedHeaders=host&X-Amz-Signature=…
// Path-style (forcePathStyle): the bucket is the first path segment, so a same-origin proxy
// can route `/<bucket>/…` to MinIO without rewriting (V1-a). Only `host` is signed: the browser
// adds Range and other headers freely; MinIO validates the signature against the Host header
// the request arrives with, which is why publicEndpoint is the origin the browser uses.

export interface PlaybackUrl {
  readonly url: string;
  /** RFC 3339 UTC; the player requests a new URL after this (V1-c). */
  readonly expiresAt: string;
  readonly expiresInSeconds: number;
}

export interface PlaybackUrlSigner {
  sign(key: string, now?: Date): Promise<PlaybackUrl>;
}

export function createPlaybackUrlSigner(config: MediaConfig): PlaybackUrlSigner {
  const client = new S3Client({
    endpoint: config.publicEndpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    // SDK ≥ 3.729 defaults to flexible checksums; for a GET that can add a signed
    // `x-amz-checksum-mode` header the browser never sends → every request would be 403.
    // Only when an operation requires it (GetObject doesn't).
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  return {
    async sign(key: string, now: Date = new Date()): Promise<PlaybackUrl> {
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: config.bucket, Key: key }),
        { expiresIn: config.urlTtlSeconds, signingDate: now },
      );
      // X-Amz-Date has whole seconds: expiry is counted from the truncated signing time.
      const signedAtMs = Math.floor(now.getTime() / 1000) * 1000;
      return {
        url,
        expiresAt: new Date(signedAtMs + config.urlTtlSeconds * 1000).toISOString(),
        expiresInSeconds: config.urlTtlSeconds,
      };
    },
  };
}
