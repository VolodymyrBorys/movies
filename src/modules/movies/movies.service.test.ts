import { beforeEach, describe, expect, it, vi } from "vitest";

// MovieService with real repository and metrics; only infrastructure clients replaced.

vi.mock("../../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

vi.mock("../../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));

vi.mock("../../infrastructure/redis.ts", () => ({
  REDIS: {
    getMoviesListVersion: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
    invalidateMoviesList: vi.fn(),
  },
}));

const { MovieService } = await import("./movies.service.ts");
const { PG } = await import("../../infrastructure/postgres.ts");
const { REDIS } = await import("../../infrastructure/redis.ts");
const { cacheRequestsTotal, metricsRegistry } = await import(
  "../../infrastructure/metrics.ts"
);
const { metricValue } = await import("../../test/metric-value.ts");

const service = new MovieService();
const cacheResult = (result: string) =>
  metricValue(cacheRequestsTotal, { cache: "movies_list", result });

beforeEach(() => {
  vi.clearAllMocks();
  metricsRegistry.resetMetrics();
  vi.mocked(REDIS.getMoviesListVersion).mockResolvedValue("v1");
  vi.mocked(REDIS.get).mockResolvedValue(null);
  vi.mocked(REDIS.set).mockResolvedValue(undefined);
  vi.mocked(PG.readQuery).mockResolvedValue({ rows: [] } as never);
  vi.mocked(PG.writeQuery).mockResolvedValue({ rows: [] } as never);
});

describe("MovieService.getMovies cache metrics", () => {
  it("counts a hit and does not query PostgreSQL", async () => {
    vi.mocked(REDIS.get).mockResolvedValue({ data: [], hasMore: false, nextCursor: null });

    await service.getMovies({ limit: 5, sort: "desc" });

    expect(await cacheResult("hit")).toBe(1);
    expect(await cacheResult("miss")).toBe(0);
    expect(PG.readQuery).not.toHaveBeenCalled();
    expect(PG.writeQuery).not.toHaveBeenCalled();
  });

  // P3.6 regression: a miss fills the cache, so it must not read a lagging replica
  // (drill: stale page cached for a full TTL after the replica caught up).
  it("counts a miss and fills the cache from the primary, not the replica", async () => {
    await service.getMovies({ limit: 5, sort: "desc" });

    expect(await cacheResult("miss")).toBe(1);
    expect(await cacheResult("hit")).toBe(0);
    expect(PG.writeQuery).toHaveBeenCalledTimes(1);
    expect(PG.readQuery).not.toHaveBeenCalled();
    expect(REDIS.set).toHaveBeenCalledTimes(1);
  });

  it("counts an error when Redis fails and serves from the replica (nothing is cached)", async () => {
    vi.mocked(REDIS.getMoviesListVersion).mockRejectedValue(new Error("redis down"));

    const page = await service.getMovies({ limit: 5, sort: "desc" });

    expect(page).toEqual({ data: [], hasMore: false, nextCursor: null });
    expect(await cacheResult("error")).toBe(1);
    expect(await cacheResult("miss")).toBe(0);
    expect(PG.readQuery).toHaveBeenCalledTimes(1);
    expect(PG.writeQuery).not.toHaveBeenCalled();
    expect(REDIS.set).not.toHaveBeenCalled();
  });

  it("does not count lookups rejected by validation", async () => {
    await expect(service.getMovies({ limit: 0, sort: "desc" })).rejects.toThrow();

    const { values } = await cacheRequestsTotal.get();
    expect(values).toHaveLength(0);
  });

  it("exposes the metric with fixed labels and the movies-api service label", async () => {
    await service.getMovies({ limit: 5, sort: "desc" });

    const text = await metricsRegistry.metrics();
    expect(text).toContain(
      'cache_requests_total{cache="movies_list",result="miss",service="movies-api"} 1',
    );
  });
});

describe("MovieService.getMovies board column (sort=rank)", () => {
  const boardResult = (result: string) =>
    metricValue(cacheRequestsTotal, { cache: "movies_board", result });

  it("reads one status in rank order under its own cache prefix and label", async () => {
    await service.getMovies({ limit: 5, sort: "rank", status: "published" });

    expect(REDIS.get).toHaveBeenCalledWith(
      "movies:v2:board:vv1:status:published:limit:5:cursor:first",
    );
    const [sql, params] = vi.mocked(PG.writeQuery).mock.calls[0]!;
    expect(sql).toMatch(/WHERE status = \$1 AND rank IS NOT NULL\s+ORDER BY rank, id/);
    expect(params).toEqual(["published", 6]);
    expect(await boardResult("miss")).toBe(1);
    expect(await cacheResult("miss")).toBe(0);
  });

  it("requires a status (direct callers; the HTTP schema rejects it first)", async () => {
    await expect(service.getMovies({ limit: 5, sort: "rank" })).rejects.toThrow(
      "status is required with sort=rank",
    );
  });

  it("rejects a list cursor on the board (400, not a cast error)", async () => {
    const listCursor = Buffer.from(
      "2026-01-01T00:00:00.000000Z,0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9",
    ).toString("base64url");

    await expect(
      service.getMovies({ limit: 5, sort: "rank", status: "draft", cursor: listCursor }),
    ).rejects.toThrow("cursor is invalid");
    expect(PG.writeQuery).not.toHaveBeenCalled();
  });
});

describe("MovieService.updateMovie board position", () => {
  it("rejects a card that names itself as a neighbour before any SQL", async () => {
    const id = "0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9";

    await expect(
      service.updateMovie(
        id.toUpperCase(),
        { status: "draft", position: { aboveId: id, belowId: null } },
        null,
      ),
    ).rejects.toThrow("a card can't be its own neighbour");
    expect(PG.transaction).not.toHaveBeenCalled();
  });
});
