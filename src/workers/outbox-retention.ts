import { setTimeout as sleep } from "node:timers/promises";
import { logger as rootLogger } from "../infrastructure/logger.ts";
import {
  outboxRetentionDeletedTotal,
  outboxRetentionDuration,
  outboxRetentionRunsTotal,
  type OutboxRetentionOutcome,
  type OutboxRetentionTable,
} from "../infrastructure/metrics.ts";
import { PG } from "../infrastructure/postgres.ts";

// Outbox retention (P3.1c): deletes done rows (processed / published) older than the retention
// period, in small batches, each its own autocommit transaction. Dead-lettered and pending rows
// never match (their done column is NULL).
//
// Batch order = pkey (`ORDER BY id`): ids grow with age, so a backlog is found at the start of
// the index without a new index (P3.1c: ~2 ms per 1000 rows on 300k). The final batch of a run
// (fewer than batchSize rows) scans the whole retention window — 21 ms per 100k rows measured;
// `outbox_retention_duration_seconds` shows when a partial index on the done column pays off.
// SKIP LOCKED: two runners (or a relay holding a row lock) never wait for each other.
//
// LAB: simplified — constants instead of config; production would also cap WAL/replica lag
// (pause when lag grows) and consider time-partitioned tables (DROP PARTITION, no dead tuples).

const logger = rootLogger.child({ component: "outbox-retention" });

export interface OutboxRetentionOptions {
  retentionDays: number;
  batchSize: number;
  /** Per table and run; the next run continues where this one stopped. */
  timeBudgetMs: number;
  /** Between full batches: spreads WAL and autovacuum work, gives replicas time. */
  pauseBetweenBatchesMs: number;
}

export const OUTBOX_RETENTION_DEFAULTS: Readonly<OutboxRetentionOptions> = {
  retentionDays: 7, // owner decision 2026-12-09
  batchSize: 1000,
  timeBudgetMs: 30_000,
  pauseBetweenBatchesMs: 50,
};

/** Identifiers are fixed literals, never input. */
const DONE_COLUMN: Record<OutboxRetentionTable, string> = {
  cache_invalidation_outbox: "processed_at",
  message_outbox: "published_at",
};

function deleteBatchSql(table: OutboxRetentionTable): string {
  const done = DONE_COLUMN[table];
  return `
    DELETE FROM ${table}
    WHERE id IN (
      SELECT id
      FROM ${table}
      WHERE ${done} < now() - make_interval(days => $1)
      ORDER BY id
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    )
  `;
}

export interface OutboxRetentionTableResult {
  table: OutboxRetentionTable;
  deleted: number;
  outcome: OutboxRetentionOutcome;
}

async function runForTable(
  table: OutboxRetentionTable,
  options: OutboxRetentionOptions,
  shouldStop: () => boolean,
): Promise<OutboxRetentionTableResult> {
  const sql = deleteBatchSql(table);
  const startedAt = performance.now();
  let deleted = 0;
  let outcome: OutboxRetentionOutcome;

  try {
    for (;;) {
      const { rowCount } = await PG.writeQuery(sql, [options.retentionDays, options.batchSize]);
      const batchDeleted = rowCount ?? 0;
      deleted += batchDeleted;
      outboxRetentionDeletedTotal.inc({ table }, batchDeleted);

      if (batchDeleted < options.batchSize) {
        outcome = "completed";
        break;
      }
      if (shouldStop()) {
        outcome = "stopped";
        break;
      }
      if (performance.now() - startedAt >= options.timeBudgetMs) {
        outcome = "budget_exhausted";
        break;
      }
      await sleep(options.pauseBetweenBatchesMs);
    }
  } catch (error) {
    outcome = "error";
    logger.error({ err: error, table, deleted }, "Outbox retention batch failed");
  }

  outboxRetentionRunsTotal.inc({ table, outcome });
  outboxRetentionDuration.observe({ table }, (performance.now() - startedAt) / 1000);
  if (deleted > 0 || outcome !== "completed") {
    logger.info({ table, deleted, outcome }, "Outbox retention run finished");
  }
  return { table, deleted, outcome };
}

/** One run over both tables; never throws (failures are counted and logged per table). */
export async function runOutboxRetention(
  overrides: Partial<OutboxRetentionOptions> = {},
  shouldStop: () => boolean = () => false,
): Promise<OutboxRetentionTableResult[]> {
  const options = { ...OUTBOX_RETENTION_DEFAULTS, ...overrides };
  const results: OutboxRetentionTableResult[] = [];
  for (const table of Object.keys(DONE_COLUMN) as OutboxRetentionTable[]) {
    if (shouldStop()) break;
    results.push(await runForTable(table, options, shouldStop));
  }
  return results;
}
