import { beforeEach, describe, expect, it, vi } from "vitest";

// Retention metrics and loop control with PostgreSQL replaced. Which rows are deleted (SQL
// semantics, SKIP LOCKED) is covered by outbox-retention.int.test.ts against real PG.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { writeQuery: vi.fn() },
}));

const { runOutboxRetention } = await import("./outbox-retention.ts");
const { PG } = await import("../infrastructure/postgres.ts");
const metrics = await import("../infrastructure/metrics.ts");
const { metricValue } = await import("../test/metric-value.ts");

const writeQuery = vi.mocked(PG.writeQuery);

/** Answers successive DELETEs with these row counts (an Error is thrown instead). */
function deletes(...counts: (number | Error)[]) {
  for (const count of counts) {
    if (count instanceof Error) writeQuery.mockRejectedValueOnce(count);
    else writeQuery.mockResolvedValueOnce({ rowCount: count } as never);
  }
}

const runs = (table: string, outcome: string) =>
  metricValue(metrics.outboxRetentionRunsTotal, { table, outcome });
const deleted = (table: string) =>
  metricValue(metrics.outboxRetentionDeletedTotal, { table });
const durationCount = (table: string) =>
  metricValue(metrics.outboxRetentionDuration, { table }, "_count");

const fast = { batchSize: 2, pauseBetweenBatchesMs: 0 };

beforeEach(() => {
  writeQuery.mockReset();
});

describe("runOutboxRetention", () => {
  it("pre-creates every table/outcome series at 0", async () => {
    for (const table of metrics.OUTBOX_RETENTION_TABLES) {
      for (const outcome of metrics.OUTBOX_RETENTION_OUTCOMES) {
        const sample = (await metrics.outboxRetentionRunsTotal.get()).values.find(
          (v) => v.labels.table === table && v.labels.outcome === outcome,
        );
        expect(sample).toBeDefined();
      }
    }
  });

  it("repeats full batches and stops at the first short one, per table", async () => {
    const cacheBefore = await deleted("cache_invalidation_outbox");
    const completedBefore = await runs("message_outbox", "completed");
    deletes(2, 2, 1, 0);

    const results = await runOutboxRetention(fast);

    expect(results).toEqual([
      { table: "cache_invalidation_outbox", deleted: 5, outcome: "completed" },
      { table: "message_outbox", deleted: 0, outcome: "completed" },
    ]);
    expect(writeQuery).toHaveBeenCalledTimes(4);
    // Parameters: retention days, batch size. Table names are literals in the SQL.
    expect(writeQuery.mock.calls[0]?.[1]).toEqual([7, 2]);
    expect(writeQuery.mock.calls[3]?.[0]).toMatch(/DELETE FROM message_outbox[\s\S]*published_at/);
    expect((await deleted("cache_invalidation_outbox")) - cacheBefore).toBe(5);
    expect((await runs("message_outbox", "completed")) - completedBefore).toBe(1);
  });

  it("counts a failed table as error, keeps what it deleted, and still runs the next table", async () => {
    const errorBefore = await runs("cache_invalidation_outbox", "error");
    const cacheBefore = await deleted("cache_invalidation_outbox");
    const durationBefore = await durationCount("cache_invalidation_outbox");
    deletes(2, new Error("statement timeout"), 0);

    const results = await runOutboxRetention(fast);

    expect(results).toEqual([
      { table: "cache_invalidation_outbox", deleted: 2, outcome: "error" },
      { table: "message_outbox", deleted: 0, outcome: "completed" },
    ]);
    expect((await runs("cache_invalidation_outbox", "error")) - errorBefore).toBe(1);
    expect((await deleted("cache_invalidation_outbox")) - cacheBefore).toBe(2);
    expect((await durationCount("cache_invalidation_outbox")) - durationBefore).toBe(1);
  });

  it("stops between batches when asked and skips the remaining tables", async () => {
    deletes(2);

    const results = await runOutboxRetention(fast, () => writeQuery.mock.calls.length > 0);

    expect(results).toEqual([
      { table: "cache_invalidation_outbox", deleted: 2, outcome: "stopped" },
    ]);
    expect(writeQuery).toHaveBeenCalledTimes(1);
  });
});
