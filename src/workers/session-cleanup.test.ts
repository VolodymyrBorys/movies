import { beforeEach, describe, expect, it, vi } from "vitest";

// Session cleanup metrics and loop control with PostgreSQL replaced. Which rows are deleted
// (absolute expiry only, SKIP LOCKED) is covered by session-cleanup.int.test.ts.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { writeQuery: vi.fn() },
}));

const { runSessionCleanup } = await import("./session-cleanup.ts");
const { PG } = await import("../infrastructure/postgres.ts");
const metrics = await import("../infrastructure/metrics.ts");
const { metricValue } = await import("../test/metric-value.ts");

const writeQuery = vi.mocked(PG.writeQuery);

function deletes(...counts: (number | Error)[]) {
  for (const count of counts) {
    if (count instanceof Error) writeQuery.mockRejectedValueOnce(count);
    else writeQuery.mockResolvedValueOnce({ rowCount: count } as never);
  }
}

const runs = (outcome: string) => metricValue(metrics.authSessionsCleanupRunsTotal, { outcome });
const deletedTotal = () => metricValue(metrics.authSessionsCleanupDeletedTotal, {});

const fast = { batchSize: 2, pauseBetweenBatchesMs: 0 };

beforeEach(() => {
  writeQuery.mockReset();
});

describe("runSessionCleanup", () => {
  it("deletes in batches until a partial batch, counting every row", async () => {
    const before = await deletedTotal();
    const completedBefore = await runs("completed");
    deletes(2, 2, 1);

    await expect(runSessionCleanup(fast)).resolves.toEqual({ deleted: 5, outcome: "completed" });

    expect(writeQuery).toHaveBeenCalledTimes(3);
    expect(writeQuery.mock.calls[0]?.[1]).toEqual([2]);
    expect(String(writeQuery.mock.calls[0]?.[0])).toMatch(/expires_at < now\(\)[\s\S]*FOR UPDATE SKIP LOCKED/);
    expect((await deletedTotal()) - before).toBe(5);
    expect((await runs("completed")) - completedBefore).toBe(1);
  });

  it("stops between batches when asked (shutdown)", async () => {
    deletes(2, 2);
    await expect(runSessionCleanup(fast, () => true)).resolves.toEqual({ deleted: 2, outcome: "stopped" });
    expect(writeQuery).toHaveBeenCalledTimes(1);
  });

  it("stops at the time budget with full batches still coming", async () => {
    deletes(2, 2, 2);
    await expect(runSessionCleanup({ ...fast, timeBudgetMs: 0 })).resolves.toEqual({
      deleted: 2,
      outcome: "budget_exhausted",
    });
  });

  it("never throws: a failing batch is an `error` run, rows already deleted stay counted", async () => {
    const errorsBefore = await runs("error");
    deletes(2, new Error("connection lost"));

    await expect(runSessionCleanup(fast)).resolves.toEqual({ deleted: 2, outcome: "error" });
    expect((await runs("error")) - errorsBefore).toBe(1);
  });
});
