import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaAsset } from "./media-assets.repository.ts";
import type { StoredPart, UploadStorage } from "./upload-storage.ts";

// UploadService with object storage and PostgreSQL replaced by in-memory fakes: the orchestration
// (resume vs conflict, the start race, part checks, complete idempotency, crash recovery). The
// SQL runs against real PostgreSQL in media-assets.int.test.ts.

vi.mock("../../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

const { UploadService, checkParts, UPLOAD_PART_SIZE_BYTES, sourceKeyFor } = await import("./upload.service.ts");
const { mediaUploadsTotal } = await import("../../infrastructure/metrics.ts");
const { metricValue } = await import("../../test/metric-value.ts");

const MiB = 1024 * 1024;
const PART = UPLOAD_PART_SIZE_BYTES;
const MOVIE = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-00000000000a";
const ID = "22222222-2222-4222-8222-222222222222";

function fakeStorage() {
  const storage = {
    createUpload: vi.fn<UploadStorage["createUpload"]>(async () => "upload-1"),
    presignPart: vi.fn<UploadStorage["presignPart"]>(
      async (_key, uploadId, n) => `http://localhost:4200/movies-media/x?uploadId=${uploadId}&partNumber=${n}`,
    ),
    listParts: vi.fn<UploadStorage["listParts"]>(async () => []),
    complete: vi.fn<UploadStorage["complete"]>(async () => undefined),
    abort: vi.fn<UploadStorage["abort"]>(async () => undefined),
    headSize: vi.fn<UploadStorage["headSize"]>(async () => null),
  };
  return storage;
}

const asset = (over: Partial<MediaAsset> = {}): MediaAsset => ({
  id: ID,
  movieId: MOVIE,
  status: "uploading",
  sourceKey: sourceKeyFor(ID),
  uploadId: "upload-1",
  contentType: "video/mp4",
  sizeBytes: 40 * MiB, // 3 parts: 16 + 16 + 8
  partSizeBytes: PART,
  ...over,
});

function fakeRepo(initial: MediaAsset | null = null) {
  let row = initial;
  return {
    get: vi.fn(async (id: string) => (row?.id === id ? row : null)),
    getActiveForMovie: vi.fn(async () => (row?.status === "uploading" ? row : null)),
    insertUploading: vi.fn(async (u: { id: string; uploadId: string; sizeBytes: number; contentType: string; sourceKey: string; partSizeBytes: number }) => {
      row = asset({ id: u.id, uploadId: u.uploadId, sizeBytes: u.sizeBytes, contentType: u.contentType, sourceKey: u.sourceKey });
      return { kind: "inserted" as const, asset: row };
    }),
    markUploaded: vi.fn(async (a: MediaAsset) => {
      if (row?.id !== a.id || row.status !== "uploading") return false;
      row = { ...row, status: "uploaded", uploadId: null };
      return true;
    }),
    markEnded: vi.fn(async (id: string, status: "aborted" | "failed") => {
      if (row?.id !== id || row.status !== "uploading") return false;
      row = { ...row, status, uploadId: null };
      return true;
    }),
    current: () => row,
  };
}

const parts = (...sizes: number[]): StoredPart[] =>
  sizes.map((sizeBytes, i) => ({ partNumber: i + 1, sizeBytes, etag: `"e${i + 1}"` }));

const events = (event: string) => metricValue(mediaUploadsTotal, { event });

let storage: ReturnType<typeof fakeStorage>;

beforeEach(() => {
  storage = fakeStorage();
});

describe("checkParts", () => {
  it("accepts 1..N with full parts and the remainder last", () => {
    expect(checkParts(asset(), parts(PART, PART, 8 * MiB))).toEqual({ missingParts: [], badParts: [] });
  });

  it("reports missing, wrong-sized and extra parts", () => {
    const stored = [...parts(PART, 5 * MiB), { partNumber: 4, sizeBytes: 1, etag: '"x"' }];
    expect(checkParts(asset(), stored)).toEqual({ missingParts: [3], badParts: [2, 4] });
  });

  it("an exact multiple has a full last part", () => {
    expect(checkParts(asset({ sizeBytes: 2 * PART }), parts(PART, PART)).badParts).toEqual([]);
  });
});

describe("start", () => {
  it("creates the S3 upload, then the row (201 'started')", async () => {
    const repo = fakeRepo();
    const service = new UploadService(storage, repo as never, () => ID);
    const before = await events("started");

    const result = await service.start(MOVIE, USER, { sizeBytes: 40 * MiB, contentType: "video/mp4" });

    expect(result).toMatchObject({ kind: "started", upload: { assetId: ID, partCount: 3, partSizeBytes: PART } });
    expect(storage.createUpload).toHaveBeenCalledWith(`uploads/${ID}/source`, "video/mp4");
    expect(repo.insertUploading).toHaveBeenCalledWith(expect.objectContaining({ uploadId: "upload-1", createdBy: USER }));
    expect(await events("started")).toBe(before + 1);
  });

  it("resumes the open upload of the same file without touching S3", async () => {
    const service = new UploadService(storage, fakeRepo(asset()) as never);

    const result = await service.start(MOVIE, USER, { sizeBytes: 40 * MiB, contentType: "video/mp4" });

    expect(result.kind).toBe("resumed");
    expect(storage.createUpload).not.toHaveBeenCalled();
  });

  it("conflict for a different file while one is open", async () => {
    const service = new UploadService(storage, fakeRepo(asset()) as never);

    const result = await service.start(MOVIE, USER, { sizeBytes: 41 * MiB, contentType: "video/mp4" });

    expect(result).toMatchObject({ kind: "conflict", upload: { assetId: ID } });
  });

  it("lost start race: aborts its own S3 upload and resumes the winner's", async () => {
    const winner = asset();
    const repo = fakeRepo();
    repo.getActiveForMovie.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    repo.insertUploading.mockResolvedValueOnce({ kind: "active_exists" } as never);
    storage.createUpload.mockResolvedValueOnce("upload-mine");
    const service = new UploadService(storage, repo as never, () => "33333333-3333-4333-8333-333333333333");

    const result = await service.start(MOVIE, USER, { sizeBytes: 40 * MiB, contentType: "video/mp4" });

    expect(result).toMatchObject({ kind: "resumed", upload: { assetId: ID } });
    expect(storage.abort).toHaveBeenCalledWith("uploads/33333333-3333-4333-8333-333333333333/source", "upload-mine");
  });

  it("unknown movie: aborts the S3 upload, movie_not_found", async () => {
    const repo = fakeRepo();
    repo.insertUploading.mockResolvedValueOnce({ kind: "movie_not_found" } as never);
    const service = new UploadService(storage, repo as never, () => ID);

    expect(await service.start(MOVIE, USER, { sizeBytes: 1, contentType: "video/mp4" })).toEqual({ kind: "movie_not_found" });
    expect(storage.abort).toHaveBeenCalledTimes(1);
  });
});

describe("partUrls", () => {
  it("presigns the requested parts of an open upload", async () => {
    const service = new UploadService(storage, fakeRepo() as never);
    const urls = await service.partUrls(asset(), [1, 3]);
    expect(urls).toEqual([
      { partNumber: 1, url: expect.stringContaining("partNumber=1") },
      { partNumber: 3, url: expect.stringContaining("partNumber=3") },
    ]);
    expect(storage.presignPart).toHaveBeenCalledWith(`uploads/${ID}/source`, "upload-1", 1, 900);
  });

  it("refuses parts beyond the file and closed uploads", async () => {
    const service = new UploadService(storage, fakeRepo() as never);
    expect(await service.partUrls(asset(), [4])).toBe("out_of_range");
    expect(await service.partUrls(asset({ status: "uploaded", uploadId: null }), [1])).toBe("not_active");
  });
});

describe("complete", () => {
  it("lists parts in S3, completes, verifies the size, marks uploaded", async () => {
    const repo = fakeRepo(asset());
    storage.listParts.mockResolvedValue(parts(PART, PART, 8 * MiB));
    storage.headSize.mockResolvedValue(40 * MiB);
    const service = new UploadService(storage, repo as never);

    const result = await service.complete(ID);

    expect(result).toMatchObject({ kind: "completed", upload: { status: "uploaded" } });
    expect(storage.complete).toHaveBeenCalledWith(`uploads/${ID}/source`, "upload-1", parts(PART, PART, 8 * MiB));
    expect(repo.markUploaded).toHaveBeenCalledTimes(1);
  });

  it("409 incomplete with the missing part numbers; nothing completed", async () => {
    storage.listParts.mockResolvedValue(parts(PART));
    const service = new UploadService(storage, fakeRepo(asset()) as never);

    expect(await service.complete(ID)).toEqual({ kind: "incomplete", missingParts: [2, 3], badParts: [] });
    expect(storage.complete).not.toHaveBeenCalled();
  });

  it("is idempotent once uploaded (no S3 call)", async () => {
    const service = new UploadService(storage, fakeRepo(asset({ status: "uploaded", uploadId: null })) as never);
    expect((await service.complete(ID)).kind).toBe("completed");
    expect(storage.listParts).not.toHaveBeenCalled();
  });

  it("crash after S3 complete: upload gone, object has the size → finishes the row", async () => {
    const repo = fakeRepo(asset());
    storage.listParts.mockResolvedValue(null);
    storage.headSize.mockResolvedValue(40 * MiB);
    const service = new UploadService(storage, repo as never);

    expect((await service.complete(ID)).kind).toBe("completed");
    expect(storage.complete).not.toHaveBeenCalled();
    expect(repo.current()?.status).toBe("uploaded");
  });

  it("upload gone and no object (expired/aborted in S3) → lost, row failed", async () => {
    const repo = fakeRepo(asset());
    storage.listParts.mockResolvedValue(null);
    const service = new UploadService(storage, repo as never);

    expect((await service.complete(ID)).kind).toBe("lost");
    expect(repo.current()?.status).toBe("failed");
  });

  it("object size differs from the declared size after complete → failed, never uploaded", async () => {
    const repo = fakeRepo(asset());
    storage.listParts.mockResolvedValue(parts(PART, PART, 8 * MiB));
    storage.headSize.mockResolvedValue(1);
    const service = new UploadService(storage, repo as never);

    expect((await service.complete(ID)).kind).toBe("lost");
    expect(repo.markUploaded).not.toHaveBeenCalled();
    expect(repo.current()?.status).toBe("failed");
  });

  it("404 for an unknown asset, 409 for an aborted one", async () => {
    expect((await new UploadService(storage, fakeRepo() as never).complete(ID)).kind).toBe("not_found");
    const aborted = fakeRepo(asset({ status: "aborted", uploadId: null }));
    expect((await new UploadService(storage, aborted as never).complete(ID)).kind).toBe("not_active");
  });
});

describe("abort", () => {
  it("aborts in S3 and marks the row aborted; idempotent", async () => {
    const repo = fakeRepo(asset());
    const service = new UploadService(storage, repo as never);

    expect(await service.abort(asset())).toBe("aborted");
    expect(storage.abort).toHaveBeenCalledWith(`uploads/${ID}/source`, "upload-1");
    expect(repo.current()?.status).toBe("aborted");
    expect(await service.abort(repo.current() as MediaAsset)).toBe("aborted");
    expect(storage.abort).toHaveBeenCalledTimes(1);
  });

  it("refuses to abort a completed upload", async () => {
    const service = new UploadService(storage, fakeRepo() as never);
    expect(await service.abort(asset({ status: "uploaded", uploadId: null }))).toBe("already_uploaded");
    expect(storage.abort).not.toHaveBeenCalled();
  });
});
