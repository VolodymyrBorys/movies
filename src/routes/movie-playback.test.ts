import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { MediaConfig } from "../config/media.ts";

// HTTP test of GET /v1/movies/:id/playback (V1): real app, routing, auth middleware, validation,
// controller and a real presign; PostgreSQL/Redis/logger replaced, AuthService maps the test
// cookie to a viewer. The media config is loaded per scenario (it is read at module load).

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
vi.mock("../modules/auth/auth.service.ts", async () => {
  const { TEST_VIEWER } = await import("../test/http-auth.ts");
  return { authService: { authenticate: async () => TEST_VIEWER } };
});

const MEDIA: MediaConfig = Object.freeze({
  publicEndpoint: "http://localhost:4200",
  accessKeyId: "test-reader",
  secretAccessKey: "test-secret-0123456789abcdef",
  bucket: "movies-media",
  sampleKey: "samples/sample-720p.mp4",
  urlTtlSeconds: 900,
  region: "us-east-1",
  uploads: null,
});

const ID = "11111111-1111-4111-8111-111111111111";
const PATH = `/v1/movies/${ID}/playback`;

async function loadApp(media: MediaConfig | null) {
  vi.resetModules();
  vi.doMock("../config/media.ts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../config/media.ts")>()),
    mediaConfig: media,
  }));
  const { app } = await import("../app.ts");
  const { PG } = await import("../infrastructure/postgres.ts");
  const { signedIn } = await import("../test/http-auth.ts");
  return { app, api: signedIn(app), writeQuery: vi.mocked(PG.writeQuery), readQuery: vi.mocked(PG.readQuery) };
}

const movieRow = { id: ID, title: "M", status: "draft", version: 3 };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /v1/movies/:id/playback (configured)", () => {
  it("200: presigned URL for the sample on the public origin, no-store, primary read", async () => {
    const { api, writeQuery, readQuery } = await loadApp(MEDIA);
    writeQuery.mockResolvedValue({ rows: [movieRow] } as never);
    const before = Date.now();

    const res = await api.get(PATH);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { url, expiresAt, expiresInSeconds, contentType } = res.body.data;
    const parsed = new URL(url);
    expect(parsed.origin).toBe("http://localhost:4200");
    expect(parsed.pathname).toBe("/movies-media/samples/sample-720p.mp4");
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(expiresInSeconds).toBe(900);
    expect(contentType).toBe("video/mp4");
    const expiresMs = Date.parse(expiresAt);
    expect(expiresMs).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 900_000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 900_000);
    // Existence checked on the primary (read-after-write), never on the replica.
    expect(writeQuery).toHaveBeenCalledTimes(1);
    expect(writeQuery.mock.calls[0]?.[1]).toEqual([ID]);
    expect(readQuery).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain(MEDIA.secretAccessKey);
  });

  it("404 MOVIE_NOT_FOUND for an unknown movie, no URL", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);
    writeQuery.mockResolvedValue({ rows: [] } as never);

    const res = await api.get(PATH);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: "MOVIE_NOT_FOUND", message: "Movie not found" } });
  });

  it("400 for an invalid id, before any DB access", async () => {
    const { api, writeQuery } = await loadApp(MEDIA);

    const res = await api.get("/v1/movies/not-a-uuid/playback");

    expect(res.status).toBe(400);
    expect(writeQuery).not.toHaveBeenCalled();
  });

  it("401 without a session, before validation and DB", async () => {
    const { app, writeQuery } = await loadApp(MEDIA);

    const res = await request(app).get("/v1/movies/not-a-uuid/playback");

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    expect(writeQuery).not.toHaveBeenCalled();
  });
});

describe("GET /v1/movies/:id/playback (not configured)", () => {
  it("503 MEDIA_NOT_CONFIGURED without touching the DB", async () => {
    const { api, writeQuery } = await loadApp(null);

    const res = await api.get(PATH);

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("MEDIA_NOT_CONFIGURED");
    expect(writeQuery).not.toHaveBeenCalled();
  });
});
