import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { MediaConfig } from "../config/media.ts";

// HTTP test of the V2 upload routes: real app, routing, auth middleware, validation, controller,
// service and repository SQL text; PostgreSQL/Redis/logger replaced, object storage replaced by a
// fake (presign/list/complete…), AuthService maps the test cookie to an admin unless a test
// switches it to a viewer. Real SQL: media-assets.int.test.ts.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});
vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));
vi.mock("../infrastructure/redis.ts", () => ({
  REDIS: { getMoviesListVersion: vi.fn(), get: vi.fn(), set: vi.fn(), invalidateMoviesList: vi.fn() },
}));
const { authenticate, storage } = vi.hoisted(() => ({
  authenticate: vi.fn(),
  storage: {
    createUpload: vi.fn(),
    presignPart: vi.fn(),
    listParts: vi.fn(),
    complete: vi.fn(),
    abort: vi.fn(),
    headSize: vi.fn(),
  },
}));
vi.mock("../modules/auth/auth.service.ts", () => ({ authService: { authenticate } }));

const MEDIA: MediaConfig = Object.freeze({
  publicEndpoint: "http://localhost:4200",
  accessKeyId: "test-reader",
  secretAccessKey: "reader-secret-0123456789",
  bucket: "movies-media",
  sampleKey: "samples/sample-720p.mp4",
  urlTtlSeconds: 900,
  region: "us-east-1",
  uploads: Object.freeze({
    s3Endpoint: "http://127.0.0.1:9000",
    writerAccessKeyId: "test-writer",
    writerSecretAccessKey: "writer-secret-0123456789",
  }),
});

const MOVIE = "11111111-1111-4111-8111-111111111111";
const ASSET = "22222222-2222-4222-8222-222222222222";
const MiB = 1024 * 1024;

async function loadApp(media: MediaConfig | null) {
  vi.resetModules();
  vi.doMock("../config/media.ts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../config/media.ts")>()),
    mediaConfig: media,
  }));
  vi.doMock("../modules/media/upload-storage.ts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../modules/media/upload-storage.ts")>()),
    createUploadStorage: () => storage,
  }));
  const { app } = await import("../app.ts");
  const { PG } = await import("../infrastructure/postgres.ts");
  const { signedIn, TEST_ADMIN, TEST_VIEWER } = await import("../test/http-auth.ts");
  const { MediaStorageUnavailableError } = await import("../modules/media/upload-storage.ts");
  authenticate.mockResolvedValue(TEST_ADMIN);
  return {
    app,
    api: signedIn(app),
    asViewer: () => authenticate.mockResolvedValue(TEST_VIEWER),
    writeQuery: vi.mocked(PG.writeQuery),
    transaction: vi.mocked(PG.transaction),
    MediaStorageUnavailableError,
  };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: ASSET,
  movie_id: MOVIE,
  status: "uploading",
  source_key: `uploads/${ASSET}/source`,
  upload_id: "upload-1",
  content_type: "video/mp4",
  size_bytes: String(40 * MiB),
  part_size_bytes: 16 * MiB,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("POST /v1/movies/:id/uploads", () => {
  it("201: opens an S3 upload, inserts the row, returns part size and count", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    storage.createUpload.mockResolvedValue("upload-1");
    writeQuery
      .mockResolvedValueOnce({ rows: [] } as never) // no active upload
      .mockResolvedValueOnce({ rows: [row()] } as never); // insert

    const res = await api.post(`/v1/movies/${MOVIE}/uploads`).send({ sizeBytes: 40 * MiB, contentType: "video/mp4" });

    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.data).toMatchObject({ assetId: ASSET, movieId: MOVIE, status: "uploading", partCount: 3 });
    expect(storage.createUpload).toHaveBeenCalledWith(expect.stringMatching(/^uploads\/.+\/source$/), "video/mp4");
  });

  it("409 UPLOAD_IN_PROGRESS for another file while one is open", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    writeQuery.mockResolvedValueOnce({ rows: [row()] } as never);

    const res = await api.post(`/v1/movies/${MOVIE}/uploads`).send({ sizeBytes: 1 * MiB, contentType: "video/mp4" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("UPLOAD_IN_PROGRESS");
    expect(res.body.data.assetId).toBe(ASSET);
    expect(storage.createUpload).not.toHaveBeenCalled();
  });

  it.each([
    ["over 2 GiB", { sizeBytes: 2 * 1024 * MiB + 1, contentType: "video/mp4" }],
    ["unsupported type", { sizeBytes: 10, contentType: "application/x-msdownload" }],
    ["unknown field", { sizeBytes: 10, contentType: "video/mp4", key: "../../etc" }],
  ])("400 for %s, before any storage or DB access", async (_case, body) => {
    const { api, writeQuery } = await loadApp(MEDIA);
    const res = await api.post(`/v1/movies/${MOVIE}/uploads`).send(body);
    expect(res.status).toBe(400);
    expect(writeQuery).not.toHaveBeenCalled();
    expect(storage.createUpload).not.toHaveBeenCalled();
  });

  it("503 MEDIA_STORAGE_UNAVAILABLE + Retry-After when object storage is down", async () => {
    const { api, writeQuery, MediaStorageUnavailableError } = await loadApp(MEDIA);
    writeQuery.mockResolvedValueOnce({ rows: [] } as never);
    storage.createUpload.mockRejectedValue(new MediaStorageUnavailableError("create", { cause: new Error("refused") }));

    const res = await api.post(`/v1/movies/${MOVIE}/uploads`).send({ sizeBytes: 10, contentType: "video/mp4" });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("MEDIA_STORAGE_UNAVAILABLE");
    expect(res.headers["retry-after"]).toBe("2");
  });

  it("403 for a viewer (V2-a: admin only), before validation and storage", async () => {
    const { api, asViewer } = await loadApp(MEDIA);
    asViewer();
    const res = await api.post(`/v1/movies/${MOVIE}/uploads`).send({});
    expect(res.status).toBe(403);
    expect(storage.createUpload).not.toHaveBeenCalled();
  });

  it("503 MEDIA_UPLOAD_NOT_CONFIGURED without the writer config", async () => {
    const { api } = await loadApp({ ...MEDIA, uploads: null });
    const res = await api.post(`/v1/movies/${MOVIE}/uploads`).send({ sizeBytes: 10, contentType: "video/mp4" });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("MEDIA_UPLOAD_NOT_CONFIGURED");
  });
});

describe("/v1/media-uploads/:assetId", () => {
  it("GET: status with the parts already stored (resume after a reload)", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    writeQuery.mockResolvedValueOnce({ rows: [row()] } as never);
    storage.listParts.mockResolvedValue([{ partNumber: 1, sizeBytes: 16 * MiB, etag: '"a"' }]);

    const res = await api.get(`/v1/media-uploads/${ASSET}`);

    expect(res.status).toBe(200);
    expect(res.body.data.uploadedParts).toEqual([{ partNumber: 1, sizeBytes: 16 * MiB }]);
    expect(JSON.stringify(res.body)).not.toContain('"a"'); // ETags stay server-side (V2-b)
  });

  it("POST part-urls: one presigned URL per requested part, no-store", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    writeQuery.mockResolvedValueOnce({ rows: [row()] } as never);
    storage.presignPart.mockImplementation(async (_k: string, _u: string, n: number) => `http://localhost:4200/p${n}`);

    const res = await api.post(`/v1/media-uploads/${ASSET}/part-urls`).send({ partNumbers: [2, 3] });

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.data.parts).toEqual([
      { partNumber: 2, url: "http://localhost:4200/p2" },
      { partNumber: 3, url: "http://localhost:4200/p3" },
    ]);
  });

  it("POST part-urls: 400 for a part beyond the file, 400 for duplicates", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    writeQuery.mockResolvedValueOnce({ rows: [row()] } as never);
    expect((await api.post(`/v1/media-uploads/${ASSET}/part-urls`).send({ partNumbers: [4] })).status).toBe(400);
    expect((await api.post(`/v1/media-uploads/${ASSET}/part-urls`).send({ partNumbers: [1, 1] })).status).toBe(400);
  });

  it("POST complete: 409 UPLOAD_INCOMPLETE lists the missing parts", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    writeQuery.mockResolvedValueOnce({ rows: [row()] } as never);
    storage.listParts.mockResolvedValue([{ partNumber: 1, sizeBytes: 16 * MiB, etag: '"a"' }]);

    const res = await api.post(`/v1/media-uploads/${ASSET}/complete`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("UPLOAD_INCOMPLETE");
    expect(res.body.data).toEqual({ missingParts: [2, 3], badParts: [] });
    expect(storage.complete).not.toHaveBeenCalled();
  });

  it("POST complete: 200 — S3 complete, size check, status + outbox in one transaction", async () => {
    const { api, writeQuery, transaction } = await loadApp(MEDIA);
    writeQuery
      .mockResolvedValueOnce({ rows: [row()] } as never) // get
      .mockResolvedValueOnce({ rows: [row({ status: "uploaded", upload_id: null })] } as never); // re-read
    storage.listParts.mockResolvedValue([
      { partNumber: 1, sizeBytes: 16 * MiB, etag: '"a"' },
      { partNumber: 2, sizeBytes: 16 * MiB, etag: '"b"' },
      { partNumber: 3, sizeBytes: 8 * MiB, etag: '"c"' },
    ]);
    storage.headSize.mockResolvedValue(40 * MiB);
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [] });
    transaction.mockImplementation(async (fn) => fn({ query } as never));

    const res = await api.post(`/v1/media-uploads/${ASSET}/complete`);

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("uploaded");
    expect(storage.complete).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toMatch(/UPDATE media_assets\s+SET status = 'uploaded'/);
    expect(query.mock.calls[1]?.[0]).toMatch(/INSERT INTO message_outbox/);
    expect(query.mock.calls[1]?.[1]?.[2]).toBe("video.uploaded");
    expect(JSON.parse(query.mock.calls[1]?.[1]?.[3] as string)).toEqual({
      schemaVersion: 1,
      assetId: ASSET,
      movieId: MOVIE,
      sourceKey: `uploads/${ASSET}/source`,
      sizeBytes: 40 * MiB,
      contentType: "video/mp4",
    });
  });

  it("DELETE: aborts → 204; 404 for an unknown asset", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    writeQuery
      .mockResolvedValueOnce({ rows: [row()] } as never) // get
      .mockResolvedValueOnce({ rowCount: 1, rows: [] } as never); // markEnded
    storage.abort.mockResolvedValue(undefined);

    expect((await api.delete(`/v1/media-uploads/${ASSET}`)).status).toBe(204);
    expect(storage.abort).toHaveBeenCalledWith(`uploads/${ASSET}/source`, "upload-1");

    writeQuery.mockResolvedValueOnce({ rows: [] } as never);
    expect((await api.delete(`/v1/media-uploads/${ASSET}`)).status).toBe(404);
  });

  it("GET without a session → 401; as a viewer → 403", async () => {
    const { app, api, asViewer } = await loadApp(MEDIA);
    expect((await request(app).get(`/v1/media-uploads/${ASSET}`)).status).toBe(401);
    asViewer();
    expect((await api.get(`/v1/media-uploads/${ASSET}`)).status).toBe(403);
  });
});
