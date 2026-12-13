import { beforeEach, describe, expect, it, vi } from "vitest";

// Review reconciliation: batch decisions, metrics and loop control with PostgreSQL replaced by
// a fake transaction client. Which rows the SQL selects (staleness, lease, SKIP LOCKED) and the
// real outbox row are covered by review-reconciliation.int.test.ts.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

interface Query {
  sql: string;
  params: unknown[];
}

const { state } = vi.hoisted(() => ({
  state: {
    /** One entry per batch: rows the SELECT returns, or an Error thrown by the transaction. */
    batches: [] as Array<Array<{ id: string; reconcile_count: number }> | Error>,
    queries: [] as Query[][],
  },
}));

vi.mock("../infrastructure/postgres.ts", () => ({
  PG: {
    transaction: async <T>(fn: (client: unknown) => Promise<T>): Promise<T> => {
      const batch = state.batches.shift();
      if (batch === undefined) throw new Error("unexpected batch");
      if (batch instanceof Error) throw batch;
      const queries: Query[] = [];
      state.queries.push(queries);
      const client = {
        query: (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          const rows = /^\s*SELECT/.test(sql)
            ? batch.map((job) => ({ ...job, movie_id: `m-${job.id}`, movie_version: 2 }))
            : [];
          return Promise.resolve({ rows, rowCount: rows.length });
        },
      };
      return fn(client);
    },
  },
}));

const { runReviewReconciliation } = await import("./review-reconciliation.ts");
const metrics = await import("../infrastructure/metrics.ts");
const { metricValue } = await import("../test/metric-value.ts");

const actions = (action: string) => metricValue(metrics.reviewReconciliationTotal, { action });
const runs = (outcome: string) => metricValue(metrics.reviewReconciliationRunsTotal, { outcome });

const fast = { batchSize: 2, pauseBetweenBatchesMs: 0, maxReconciles: 3 };

const job = (id: string, reconcileCount = 0) => ({ id, reconcile_count: reconcileCount });

beforeEach(() => {
  state.batches = [];
  state.queries = [];
});

describe("runReviewReconciliation", () => {
  it("re-enqueues under the limit and fails at it, in one transaction per batch", async () => {
    const requeuedBefore = await actions("requeued");
    const failedBefore = await actions("failed");
    state.batches.push([job("a", 0), job("b", 3)], [job("c", 2)]);

    await expect(runReviewReconciliation(fast)).resolves.toEqual({
      requeued: 2,
      failed: 1,
      outcome: "completed",
    });

    const first = state.queries[0] ?? [];
    expect(first[0]?.sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(first[0]?.params).toEqual([15 * 60, 2]);
    const fail = first.find((q) => /SET status = 'failed'/.test(q.sql));
    expect(fail?.params).toEqual([["b"], "reconciliation: no delivery after 3 re-enqueues"]);
    const requeue = first.find((q) => /SET status = 'queued'/.test(q.sql));
    expect(requeue?.params).toEqual([["a"]]);
    const outbox = first.filter((q) => /INSERT INTO message_outbox/.test(q.sql));
    expect(outbox).toHaveLength(1);
    expect(JSON.parse(String(outbox[0]?.params[3]))).toEqual({
      schemaVersion: 1,
      jobId: "a",
      movieId: "m-a",
      movieVersion: 2,
    });

    expect((await actions("requeued")) - requeuedBefore).toBe(2);
    expect((await actions("failed")) - failedBefore).toBe(1);
  });

  it("runs only the SELECT when nothing is stuck", async () => {
    const completedBefore = await runs("completed");
    state.batches.push([]);

    await expect(runReviewReconciliation(fast)).resolves.toEqual({
      requeued: 0,
      failed: 0,
      outcome: "completed",
    });
    expect(state.queries[0]).toHaveLength(1);
    expect((await runs("completed")) - completedBefore).toBe(1);
  });

  it("stops between batches when asked (shutdown)", async () => {
    state.batches.push([job("a"), job("b")], [job("c")]);
    await expect(runReviewReconciliation(fast, () => true)).resolves.toEqual({
      requeued: 2,
      failed: 0,
      outcome: "stopped",
    });
    expect(state.batches).toHaveLength(1);
  });

  it("stops at the time budget with full batches still coming", async () => {
    state.batches.push([job("a"), job("b")], [job("c")]);
    await expect(runReviewReconciliation({ ...fast, timeBudgetMs: 0 })).resolves.toMatchObject({
      outcome: "budget_exhausted",
    });
  });

  it("never throws: a failed batch is an `error` run and is not counted", async () => {
    const errorsBefore = await runs("error");
    const requeuedBefore = await actions("requeued");
    state.batches.push([job("a"), job("b")], new Error("connection lost"));

    await expect(runReviewReconciliation(fast)).resolves.toEqual({
      requeued: 2,
      failed: 0,
      outcome: "error",
    });
    expect((await runs("error")) - errorsBefore).toBe(1);
    expect((await actions("requeued")) - requeuedBefore).toBe(2);
  });
});
