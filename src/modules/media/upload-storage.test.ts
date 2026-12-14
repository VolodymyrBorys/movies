import { afterEach, describe, expect, it, vi } from "vitest";
import { S3Client } from "@aws-sdk/client-s3";
import type { MediaConfig, MediaUploadConfig } from "../../config/media.ts";
import { MediaStorageUnavailableError, createUploadStorage } from "./upload-storage.ts";

// Real presign (local, no network) + error classification with S3Client.send replaced.

const MEDIA: MediaConfig = Object.freeze({
  publicEndpoint: "http://localhost:4200",
  accessKeyId: "test-reader",
  secretAccessKey: "reader-secret-0123456789",
  bucket: "movies-media",
  sampleKey: "samples/sample-720p.mp4",
  urlTtlSeconds: 900,
  region: "us-east-1",
  uploads: null,
});
const UPLOADS: MediaUploadConfig = Object.freeze({
  s3Endpoint: "http://127.0.0.1:9000",
  writerAccessKeyId: "test-writer",
  writerSecretAccessKey: "writer-secret-0123456789",
});
const KEY = "uploads/22222222-2222-4222-8222-222222222222/source";

const storage = () => createUploadStorage(MEDIA, UPLOADS);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("presignPart", () => {
  it("signs a PUT of exactly one part on the browser's origin with the WRITER key, only host signed", async () => {
    const url = new URL(await storage().presignPart(KEY, "upload-1", 7, 900));

    expect(url.origin).toBe("http://localhost:4200");
    expect(url.pathname).toBe(`/movies-media/${KEY}`);
    expect(url.searchParams.get("uploadId")).toBe("upload-1");
    expect(url.searchParams.get("partNumber")).toBe("7");
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^test-writer\//);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect([...url.searchParams.keys()].some((k) => k.toLowerCase().includes("checksum"))).toBe(false);
    expect(url.toString()).not.toContain(UPLOADS.writerSecretAccessKey);
  });
});

describe("error classification", () => {
  const send = () => vi.spyOn(S3Client.prototype, "send");

  it("listParts: NoSuchUpload → null (the upload is gone)", async () => {
    send().mockRejectedValue(Object.assign(new Error("gone"), { name: "NoSuchUpload" }));
    expect(await storage().listParts(KEY, "upload-1")).toBeNull();
  });

  it("listParts: follows pagination and sorts by part number", async () => {
    send()
      .mockResolvedValueOnce({
        Parts: [{ PartNumber: 2, Size: 5, ETag: '"b"' }],
        IsTruncated: true,
        NextPartNumberMarker: "2",
      } as never)
      .mockResolvedValueOnce({ Parts: [{ PartNumber: 1, Size: 5, ETag: '"a"' }], IsTruncated: false } as never);

    expect(await storage().listParts(KEY, "upload-1")).toEqual([
      { partNumber: 1, sizeBytes: 5, etag: '"a"' },
      { partNumber: 2, sizeBytes: 5, etag: '"b"' },
    ]);
  });

  it("headSize: 404 → null", async () => {
    send().mockRejectedValue(Object.assign(new Error("nf"), { name: "NotFound", $metadata: { httpStatusCode: 404 } }));
    expect(await storage().headSize(KEY)).toBeNull();
  });

  it("abort: an unknown upload is fine (idempotent)", async () => {
    send().mockRejectedValue(Object.assign(new Error("gone"), { name: "NoSuchUpload" }));
    await expect(storage().abort(KEY, "upload-1")).resolves.toBeUndefined();
  });

  it.each([
    ["connection refused", Object.assign(new Error("refused"), { code: "ECONNREFUSED" })],
    ["timeout", Object.assign(new Error("slow"), { name: "TimeoutError" })],
    ["5xx", Object.assign(new Error("busy"), { name: "SlowDown", $metadata: { httpStatusCode: 503 } })],
  ])("%s → MediaStorageUnavailableError (503 to the client)", async (_case, error) => {
    send().mockRejectedValue(error);
    await expect(storage().createUpload(KEY, "video/mp4")).rejects.toBeInstanceOf(MediaStorageUnavailableError);
  });

  it("an S3 answer such as AccessDenied stays the original error (500, not 'unavailable')", async () => {
    const denied = Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
    send().mockRejectedValue(denied);
    await expect(storage().createUpload(KEY, "video/mp4")).rejects.toBe(denied);
  });
});
