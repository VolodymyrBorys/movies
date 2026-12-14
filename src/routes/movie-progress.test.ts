import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// HTTP test of /v1/movies/:id/progress (V1.6): real app, routing, auth middleware, validation,
// controller, repository SQL text; PostgreSQL/Redis/logger replaced, AuthService maps the test
// cookie to a viewer. The SQL itself runs against real PostgreSQL in progress.int.test.ts.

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

const { app } = await import("../app.ts");
const { PG } = await import("../infrastructure/postgres.ts");
const { signedIn, TEST_VIEWER } = await import("../test/http-auth.ts");
const { playbackProgressWritesTotal } = await import("../infrastructure/metrics.ts");
const { metricValue } = await import("../test/metric-value.ts");

const writeQuery = vi.mocked(PG.writeQuery);
const readQuery = vi.mocked(PG.readQuery);
const api = signedIn(app);

const ID = "11111111-1111-4111-8111-111111111111";
const PATH = `/v1/movies/${ID}/progress`;
const BODY = {
  positionSeconds: 272.4,
  durationSeconds: 600,
  sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e",
  seq: 3,
};

const writes = (outcome: string) => metricValue(playbackProgressWritesTotal, { outcome });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /v1/movies/:id/progress", () => {
  it("200 {data: progress} for the signed-in user, from the primary, no-store", async () => {
    writeQuery.mockResolvedValue({
      rows: [{ position_seconds: 272.4, duration_seconds: 600, updated_at: "2026-12-14T10:00:00.000001Z" }],
    } as never);

    const res = await api.get(PATH);

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({
      data: { positionSeconds: 272.4, durationSeconds: 600, updatedAt: "2026-12-14T10:00:00.000001Z" },
    });
    expect(writeQuery.mock.calls[0]?.[1]).toEqual([TEST_VIEWER.id, ID]);
    expect(readQuery).not.toHaveBeenCalled();
  });

  it("200 {data: null} when nothing is saved", async () => {
    writeQuery.mockResolvedValue({ rows: [] } as never);

    const res = await api.get(PATH);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: null });
  });

  it("401 without a session", async () => {
    const res = await request(app).get(PATH);
    expect(res.status).toBe(401);
    expect(writeQuery).not.toHaveBeenCalled();
  });
});

describe("PUT /v1/movies/:id/progress", () => {
  it("204 and an upsert keyed by the SESSION user (never a user from the body)", async () => {
    writeQuery.mockResolvedValue({ rowCount: 1, rows: [] } as never);
    const before = await writes("written");

    const res = await api.put(PATH).send(BODY);

    expect(res.status).toBe(204);
    const [sql, params] = writeQuery.mock.calls[0] ?? [];
    expect(sql).toMatch(/ON CONFLICT \(user_id, movie_id\) DO UPDATE/);
    expect(sql).toMatch(/WHERE playback_progress\.session_id <> EXCLUDED\.session_id\s+OR EXCLUDED\.seq > playback_progress\.seq/);
    expect(params).toEqual([TEST_VIEWER.id, ID, 272.4, 600, BODY.sessionId, 3]);
    expect(await writes("written")).toBe(before + 1);
  });

  it("204 for a stale heartbeat (row kept), counted as stale", async () => {
    writeQuery.mockResolvedValue({ rowCount: 0, rows: [] } as never);
    const before = await writes("stale");

    const res = await api.put(PATH).send(BODY);

    expect(res.status).toBe(204);
    expect(await writes("stale")).toBe(before + 1);
  });

  it("404 MOVIE_NOT_FOUND on the movie FK violation", async () => {
    writeQuery.mockRejectedValue(
      Object.assign(new Error("fk"), { code: "23503", constraint: "playback_progress_movie_fk" }),
    );

    const res = await api.put(PATH).send(BODY);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("MOVIE_NOT_FOUND");
  });

  it("500 (not 404) on the USER FK violation: a deleted user is not a missing movie", async () => {
    writeQuery.mockRejectedValue(
      Object.assign(new Error("fk"), { code: "23503", constraint: "playback_progress_user_fk" }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await api.put(PATH).send(BODY);

    expect(res.status).toBe(500);
  });

  it("400 for an invalid body, before any DB access", async () => {
    const res = await api.put(PATH).send({ ...BODY, positionSeconds: 700 });

    expect(res.status).toBe(400);
    expect(writeQuery).not.toHaveBeenCalled();
  });

  it("403 CSRF_REJECTED without an Origin (state-changing method)", async () => {
    const res = await request(app)
      .put(PATH)
      .set("Cookie", `__Host-sid=${"T".repeat(43)}`)
      .send(BODY);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_REJECTED");
    expect(writeQuery).not.toHaveBeenCalled();
  });
});

describe("DELETE /v1/movies/:id/progress", () => {
  it("204, deletes only the session user's row", async () => {
    writeQuery.mockResolvedValue({ rowCount: 0, rows: [] } as never);

    const res = await api.delete(PATH);

    expect(res.status).toBe(204);
    expect(writeQuery.mock.calls[0]?.[0]).toMatch(/DELETE FROM playback_progress WHERE user_id = \$1 AND movie_id = \$2/);
    expect(writeQuery.mock.calls[0]?.[1]).toEqual([TEST_VIEWER.id, ID]);
  });
});
