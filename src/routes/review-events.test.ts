import { beforeEach, describe, expect, it, vi } from "vitest";

// HTTP-level test of GET /v1/review-events/:id (live review text, SSE): real app, router,
// auth chain, params validation and controller; PG and Redis replaced. The loop's branches
// (Redis down, cap, heartbeat, retries) are unit-tested in review-events.test.ts.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));

const { xRange } = vi.hoisted(() => ({ xRange: vi.fn() }));
vi.mock("../infrastructure/redis.ts", () => ({
  REDIS: {
    client: { xRange },
    getMoviesListVersion: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
    invalidateMoviesList: vi.fn(),
  },
}));

vi.mock("../modules/auth/auth.service.ts", async () => {
  const { TEST_VIEWER } = await import("../test/http-auth.ts");
  return { authService: { authenticate: async () => TEST_VIEWER } };
});

const { app } = await import("../app.ts");
const { PG } = await import("../infrastructure/postgres.ts");
const { signedIn } = await import("../test/http-auth.ts");
const api = signedIn(app);

const writeQuery = vi.mocked(PG.writeQuery);

const JOB_ID = "22222222-2222-4222-8222-222222222222";
const PATH = `/v1/review-events/${JOB_ID}`;

function row(status: string, review: string | null = null) {
  return {
    id: JOB_ID,
    movie_id: "11111111-1111-4111-8111-111111111111",
    movie_version: 3,
    status,
    attempts: 1,
    review,
    model: review === null ? null : "qwen3:8b",
    created_at: "2026-12-13T10:00:00.123456Z",
    started_at: null,
    finished_at: null,
  };
}

/** SSE body → [id | null, event, data] (comments and the retry line skipped). */
function frames(body: string): [string | null, string, unknown][] {
  return body
    .split("\n\n")
    .filter((block) => /^(id|event): /.test(block))
    .map((block) => {
      const lines = block.split("\n");
      const id = lines.find((l) => l.startsWith("id: "))?.slice(4) ?? null;
      const event = lines.find((l) => l.startsWith("event: "))!.slice(7);
      const data = JSON.parse(lines.find((l) => l.startsWith("data: "))!.slice(6));
      return [id, event, data];
    });
}

beforeEach(() => {
  vi.clearAllMocks();
  xRange.mockResolvedValue([]);
});

describe("GET /v1/review-events/:id", () => {
  it("404 JSON (no stream) for an unknown job", async () => {
    writeQuery.mockResolvedValueOnce({ rows: [] } as never);

    const res = await api.get(PATH);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("REVIEW_JOB_NOT_FOUND");
    expect(xRange).not.toHaveBeenCalled();
  });

  it("400 for an invalid id", async () => {
    const res = await api.get("/v1/review-events/not-a-uuid");

    expect(res.status).toBe(400);
  });

  it("a finished job: SSE with `done` only, no Redis read", async () => {
    writeQuery.mockResolvedValueOnce({ rows: [row("succeeded", "Fine.")] } as never);

    const res = await api.get(PATH);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(res.headers["cache-control"]).toContain("no-cache");
    expect(res.text.startsWith("retry: ")).toBe(true);
    expect(frames(res.text)).toEqual([[null, "done", expect.objectContaining({ status: "succeeded", review: "Fine." })]]);
    expect(xRange).not.toHaveBeenCalled();
  });

  it("streams draft entries with ids, then `done` from PostgreSQL after `end`", async () => {
    writeQuery
      .mockResolvedValueOnce({ rows: [row("running")] } as never)
      .mockResolvedValueOnce({ rows: [row("succeeded", "Hello world")] } as never);
    xRange.mockResolvedValueOnce([
      { id: "1-0", message: { type: "attempt", attempt: "1" } },
      { id: "1-1", message: { type: "delta", attempt: "1", text: "Hello world" } },
      { id: "1-2", message: { type: "end", attempt: "1" } },
    ]);

    const res = await api.get(PATH);

    expect(frames(res.text)).toEqual([
      ["1-0", "attempt", { attempt: 1 }],
      ["1-1", "delta", { attempt: 1, text: "Hello world" }],
      [null, "done", expect.objectContaining({ status: "succeeded", review: "Hello world" })],
    ]);
    expect(xRange).toHaveBeenCalledWith(`reviews:stream:${JOB_ID}`, "-", "+", { COUNT: 200 });
  });

  it("resumes strictly after Last-Event-ID; a malformed one starts over", async () => {
    writeQuery
      .mockResolvedValueOnce({ rows: [row("running")] } as never)
      .mockResolvedValueOnce({ rows: [row("failed")] } as never);
    xRange.mockResolvedValueOnce([{ id: "6-0", message: { type: "end", attempt: "2" } }]);

    await api.get(PATH).set("Last-Event-ID", "5-3");

    expect(xRange).toHaveBeenCalledWith(`reviews:stream:${JOB_ID}`, "(5-3", "+", { COUNT: 200 });

    writeQuery
      .mockResolvedValueOnce({ rows: [row("running")] } as never)
      .mockResolvedValueOnce({ rows: [row("failed")] } as never);
    xRange.mockResolvedValueOnce([{ id: "7-0", message: { type: "end", attempt: "2" } }]);

    await api.get(PATH).set("Last-Event-ID", "$");

    expect(xRange).toHaveBeenLastCalledWith(`reviews:stream:${JOB_ID}`, "-", "+", { COUNT: 200 });
  });
});
