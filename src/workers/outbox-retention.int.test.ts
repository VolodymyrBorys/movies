import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../infrastructure/postgres.ts";
import { outboxRetentionDeletedTotal } from "../infrastructure/metrics.ts";
import { metricValue } from "../test/metric-value.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../test/integration-db.ts";
import { runOutboxRetention } from "./outbox-retention.ts";

// Integration (P3.1c): retention DELETE against real PostgreSQL. Which rows go, which stay,
// batching, concurrent runs.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

type RowKind = "old_done" | "recent_done" | "old_dead" | "pending";

/** done/dead timestamps: "old" = 10 days ago (past the 7-day cutoff), "recent" = 1 day ago. */
async function insertCacheEvent(kind: RowKind): Promise<void> {
  const processed = kind === "old_done" ? "now() - interval '10 days'"
    : kind === "recent_done" ? "now() - interval '1 day'" : "NULL";
  const dead = kind === "old_dead" ? "now() - interval '10 days'" : "NULL";
  await PG.writeQuery(`
    INSERT INTO cache_invalidation_outbox
      (aggregate_type, aggregate_id, event_type, processed_at, dead_lettered_at)
    VALUES ('movie', $1, 'movies.list.invalidate', ${processed}, ${dead})
  `, [kind]);
}

async function insertMessage(kind: RowKind): Promise<void> {
  const published = kind === "old_done" ? "now() - interval '10 days'"
    : kind === "recent_done" ? "now() - interval '1 day'" : "NULL";
  const dead = kind === "old_dead" ? "now() - interval '10 days'" : "NULL";
  await PG.writeQuery(`
    INSERT INTO message_outbox
      (aggregate_type, aggregate_id, routing_key, payload, published_at, dead_lettered_at)
    VALUES ('review_job', $1, 'review.requested', '{}'::jsonb, ${published}, ${dead})
  `, [kind]);
}

async function remainingKinds(table: "cache_invalidation_outbox" | "message_outbox") {
  const { rows } = await PG.writeQuery<{ aggregate_id: string; n: string }>(
    `SELECT aggregate_id, count(*) AS n FROM ${table} GROUP BY aggregate_id ORDER BY aggregate_id`,
  );
  return Object.fromEntries(rows.map((r) => [r.aggregate_id, Number(r.n)]));
}

const deletedMetric = (table: string) => metricValue(outboxRetentionDeletedTotal, { table });

describe("outbox retention", () => {
  it("deletes only done rows older than the retention period, in both tables", async () => {
    for (const kind of ["old_done", "old_done", "recent_done", "old_dead", "pending"] as const) {
      await insertCacheEvent(kind);
      await insertMessage(kind);
    }

    const results = await runOutboxRetention({ pauseBetweenBatchesMs: 0 });

    expect(results).toEqual([
      { table: "cache_invalidation_outbox", deleted: 2, outcome: "completed" },
      { table: "message_outbox", deleted: 2, outcome: "completed" },
    ]);
    const kept = { old_dead: 1, pending: 1, recent_done: 1 };
    expect(await remainingKinds("cache_invalidation_outbox")).toEqual(kept);
    expect(await remainingKinds("message_outbox")).toEqual(kept);
  });

  it("works through a backlog in batches until a batch is not full", async () => {
    for (let i = 0; i < 5; i += 1) await insertCacheEvent("old_done");

    const [cache] = await runOutboxRetention({ batchSize: 2, pauseBetweenBatchesMs: 0 });

    // Batches 2 + 2 + 1: the short batch ends the run.
    expect(cache).toEqual({ table: "cache_invalidation_outbox", deleted: 5, outcome: "completed" });
    expect(await remainingKinds("cache_invalidation_outbox")).toEqual({});
  });

  it("stops at the time budget and leaves the rest for the next run", async () => {
    for (let i = 0; i < 5; i += 1) await insertCacheEvent("old_done");

    const [cache] = await runOutboxRetention({
      batchSize: 2,
      timeBudgetMs: 0,
      pauseBetweenBatchesMs: 0,
    });

    expect(cache).toEqual({
      table: "cache_invalidation_outbox",
      deleted: 2,
      outcome: "budget_exhausted",
    });
    expect(await remainingKinds("cache_invalidation_outbox")).toEqual({ old_done: 3 });
  });

  it("lets two concurrent runs share the work without double counting (SKIP LOCKED)", async () => {
    for (let i = 0; i < 40; i += 1) await insertCacheEvent("old_done");
    const before = await deletedMetric("cache_invalidation_outbox");

    const runs = await Promise.all([
      runOutboxRetention({ batchSize: 3, pauseBetweenBatchesMs: 0 }),
      runOutboxRetention({ batchSize: 3, pauseBetweenBatchesMs: 0 }),
    ]);

    const deleted = runs.map((r) => r[0]?.deleted ?? 0);
    expect((deleted[0] ?? 0) + (deleted[1] ?? 0)).toBe(40);
    expect(runs.every((r) => r[0]?.outcome === "completed")).toBe(true);
    expect((await deletedMetric("cache_invalidation_outbox")) - before).toBe(40);
    expect(await remainingKinds("cache_invalidation_outbox")).toEqual({});
  });
});
