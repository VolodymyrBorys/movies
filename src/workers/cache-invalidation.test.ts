import { beforeEach, describe, expect, it, vi } from "vitest";

// Worker metrics with PostgreSQL/Redis replaced. SQL semantics (SKIP LOCKED, lease,
// backoff in the DB) are covered by cache-invalidation.int.test.ts against real PG.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { transaction: vi.fn(), writeQuery: vi.fn() },
}));

vi.mock("../infrastructure/redis.ts", () => ({
  REDIS: { invalidateMoviesList: vi.fn(), client: { xAdd: vi.fn() } },
}));

const { runCacheInvalidationBatch, refreshOutboxBacklogMetrics } = await import(
  "./cache-invalidation.ts"
);
const { PG } = await import("../infrastructure/postgres.ts");
const { REDIS } = await import("../infrastructure/redis.ts");
const metrics = await import("../infrastructure/metrics.ts");
const { metricValue } = await import("../test/metric-value.ts");

const transaction = vi.mocked(PG.transaction);
const writeQuery = vi.mocked(PG.writeQuery);

function claim(
  events: ({ id: string; event_type: string; attempts: number } & Record<string, unknown>)[],
) {
  transaction.mockImplementation(async (callback) =>
    callback({ query: async () => ({ rows: events }) } as never),
  );
}

const outboxResult = (result: string) =>
  metricValue(metrics.outboxEventsTotal, { result });
const batchCount = () => metricValue(metrics.outboxBatchDuration, {}, "_count");

beforeEach(() => {
  vi.clearAllMocks();
  metrics.metricsRegistry.resetMetrics();
  vi.mocked(REDIS.invalidateMoviesList).mockResolvedValue("v2");
  writeQuery.mockResolvedValue({ rowCount: 1, rows: [] } as never);
});

describe("runCacheInvalidationBatch metrics", () => {
  it("counts processed events and observes batch duration", async () => {
    claim([
      { id: "1", event_type: "movies.list.invalidate", attempts: 1 },
      { id: "2", event_type: "movies.list.invalidate", attempts: 1 },
    ]);

    expect(await runCacheInvalidationBatch()).toBe(2);

    expect(await outboxResult("processed")).toBe(2);
    expect(await batchCount()).toBe(1);
  });

  it("does not observe duration for empty polls", async () => {
    claim([]);

    await runCacheInvalidationBatch();

    expect(await batchCount()).toBe(0);
  });

  it("counts a scheduled retry when handling fails", async () => {
    claim([{ id: "1", event_type: "unknown.event", attempts: 1 }]);

    await runCacheInvalidationBatch();

    expect(await outboxResult("retry_scheduled")).toBe(1);
    expect(await outboxResult("processed")).toBe(0);
  });

  it("counts a dead-lettered event on the last attempt", async () => {
    claim([{ id: "1", event_type: "unknown.event", attempts: 20 }]);

    await runCacheInvalidationBatch();

    expect(await outboxResult("dead_lettered")).toBe(1);
    expect(await outboxResult("retry_scheduled")).toBe(0);
  });

  it("counts reschedule_failed when the retry cannot be persisted", async () => {
    claim([{ id: "1", event_type: "unknown.event", attempts: 1 }]);
    writeQuery.mockRejectedValue(new Error("db down"));

    await runCacheInvalidationBatch();

    expect(await outboxResult("reschedule_failed")).toBe(1);
    expect(await outboxResult("retry_scheduled")).toBe(0);
  });
});

describe("board events (B1)", () => {
  const movieId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
  const movieEvent = (attempts = 1) => ({
    id: "1",
    aggregate_type: "movie",
    aggregate_id: movieId,
    event_type: "movies.list.invalidate",
    attempts,
    lag_seconds: 0.4,
  });
  const xAdd = () => vi.mocked(REDIS.client.xAdd);
  const published = (type: string) => metricValue(metrics.boardEventsPublishedTotal, { type });

  /** Snapshot query → `snapshotRows` (or a rejection); every other statement → 1 row updated. */
  function snapshotQuery(snapshotRows: unknown[] | Error) {
    writeQuery.mockImplementation((async (sql: string) => {
      if (sql.includes("FROM movies")) {
        if (snapshotRows instanceof Error) throw snapshotRows;
        return { rows: snapshotRows, rowCount: snapshotRows.length };
      }
      return { rows: [], rowCount: 1 };
    }) as never);
  }

  beforeEach(() => {
    xAdd().mockResolvedValue("1-0");
  });

  it("appends the movie's current state after invalidating the list cache", async () => {
    claim([movieEvent()]);
    snapshotQuery([{ id: movieId, title: "Heat", status: "published", rank: "1.5", version: 3 }]);

    await runCacheInvalidationBatch();

    expect(xAdd()).toHaveBeenCalledWith(
      "movies:board:events",
      "*",
      { type: "upsert", id: movieId, title: "Heat", status: "published", rank: "1.5", version: "3" },
      { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: 10_000 } },
    );
    expect(vi.mocked(REDIS.invalidateMoviesList).mock.invocationCallOrder[0]).toBeLessThan(
      xAdd().mock.invocationCallOrder[0]!,
    );
    expect(await published("upsert")).toBe(1);
    expect(await outboxResult("processed")).toBe(1);
    expect(await metricValue(metrics.boardEventLagSeconds, {}, "_count")).toBe(1);
  });

  it("appends `removed` when the movie no longer exists", async () => {
    claim([movieEvent()]);
    snapshotQuery([]);

    await runCacheInvalidationBatch();

    expect(xAdd().mock.calls[0]?.[2]).toEqual({ type: "removed", id: movieId });
    expect(await published("removed")).toBe(1);
  });

  it("matches an upper-case aggregate_id (from the request path) to the lower-case row", async () => {
    claim([{ ...movieEvent(), aggregate_id: movieId.toUpperCase() }]);
    snapshotQuery([{ id: movieId, title: "Heat", status: "draft", rank: "1", version: 2 }]);

    await runCacheInvalidationBatch();

    expect(xAdd().mock.calls[0]?.[2]).toMatchObject({ type: "upsert", id: movieId });
  });

  it("publishes nothing for a non-uuid aggregate_id, and still processes the event", async () => {
    claim([{ ...movieEvent(), aggregate_id: "test" }]);
    snapshotQuery([]);

    await runCacheInvalidationBatch();

    expect(writeQuery.mock.calls.some(([sql]) => String(sql).includes("FROM movies"))).toBe(false);
    expect(xAdd()).not.toHaveBeenCalled();
    expect(await outboxResult("processed")).toBe(1);
  });

  it("reads all snapshots of a batch in one query", async () => {
    claim([movieEvent(), { ...movieEvent(), id: "2" }]);
    snapshotQuery([]);

    await runCacheInvalidationBatch();

    const snapshotCalls = writeQuery.mock.calls.filter(([sql]) => String(sql).includes("FROM movies"));
    expect(snapshotCalls).toHaveLength(1);
    expect(snapshotCalls[0]?.[1]).toEqual([[movieId]]);
  });

  it("retries the event when the append fails; nothing counted as published", async () => {
    claim([movieEvent()]);
    snapshotQuery([]);
    xAdd().mockRejectedValue(new Error("redis down"));

    await runCacheInvalidationBatch();

    expect(await outboxResult("retry_scheduled")).toBe(1);
    expect(await outboxResult("processed")).toBe(0);
    expect(await published("removed")).toBe(0);
  });

  it("retries every event of the batch when the snapshot query fails", async () => {
    claim([movieEvent(), { ...movieEvent(), id: "2" }]);
    snapshotQuery(new Error("db down"));

    await runCacheInvalidationBatch();

    expect(await outboxResult("retry_scheduled")).toBe(2);
    expect(REDIS.invalidateMoviesList).not.toHaveBeenCalled();
    expect(xAdd()).not.toHaveBeenCalled();
  });
});

describe("refreshOutboxBacklogMetrics", () => {
  // Module-level throttle state persists across tests: use far-apart timestamps.
  it("sets backlog gauges and the refresh timestamp", async () => {
    writeQuery.mockResolvedValue({
      rows: [{ pending: 7, oldest_age_seconds: 42.5 }],
    } as never);

    await refreshOutboxBacklogMetrics(1_000_000_000);

    expect(await metricValue(metrics.outboxPendingEvents)).toBe(7);
    expect(await metricValue(metrics.outboxOldestPendingAge)).toBe(42.5);
    expect(await metricValue(metrics.outboxBacklogRefreshedAt)).toBe(1_000_000);
  });

  it("queries at most once per 10 s", async () => {
    writeQuery.mockResolvedValue({
      rows: [{ pending: 0, oldest_age_seconds: 0 }],
    } as never);

    await refreshOutboxBacklogMetrics(2_000_000_000);
    await refreshOutboxBacklogMetrics(2_000_009_999);
    expect(writeQuery).toHaveBeenCalledTimes(1);

    await refreshOutboxBacklogMetrics(2_000_010_000);
    expect(writeQuery).toHaveBeenCalledTimes(2);
  });

  it("keeps previous values and the old timestamp when the query fails", async () => {
    writeQuery.mockResolvedValueOnce({
      rows: [{ pending: 3, oldest_age_seconds: 1 }],
    } as never);
    await refreshOutboxBacklogMetrics(3_000_000_000);

    writeQuery.mockRejectedValueOnce(new Error("db down"));
    await expect(
      refreshOutboxBacklogMetrics(3_000_020_000),
    ).resolves.toBeUndefined();

    expect(await metricValue(metrics.outboxPendingEvents)).toBe(3);
    expect(await metricValue(metrics.outboxBacklogRefreshedAt)).toBe(3_000_000);
  });
});
