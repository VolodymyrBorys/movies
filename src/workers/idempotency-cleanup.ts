import { setTimeout as sleep } from "node:timers/promises";
import { logger as rootLogger } from "../infrastructure/logger.ts";
import {
  idempotencyKeysCleanupDeletedTotal,
  idempotencyKeysCleanupRunsTotal,
  type OutboxRetentionOutcome,
} from "../infrastructure/metrics.ts";
import { PG } from "../infrastructure/postgres.ts";

// Idempotency key cleanup (P10.7 d): deletes keys past expires_at in small batches, each its
// own autocommit statement — same shape as session cleanup (P12.6), run by the same worker loop
// (outbox-retention-runner.ts).
//
// Storage hygiene, not correctness: an expired key is already ignored by the app (the next
// request with it takes the row over in claimKey's ON CONFLICT ... WHERE expires_at <= now()).
// Races with that takeover (both READ COMMITTED):
// - a request holds the row (claim in flight, or a live-row conflict wait) → SKIP LOCKED skips it;
// - a takeover commits between this statement's snapshot and its row lock → FOR UPDATE re-checks
//   the WHERE on the new row version (expires_at now in the future) and drops the row;
// - this DELETE holds the row first → the request's INSERT waits for it, then inserts a new row.
// Uncommitted keys (status_code NULL) are always locked by their owning transaction, so a
// half-written key is never deleted here.

const logger = rootLogger.child({ component: "idempotency-cleanup" });

export interface IdempotencyCleanupOptions {
  batchSize: number;
  timeBudgetMs: number;
  pauseBetweenBatchesMs: number;
}

export const IDEMPOTENCY_CLEANUP_DEFAULTS: Readonly<IdempotencyCleanupOptions> = {
  batchSize: 1000,
  timeBudgetMs: 30_000,
  pauseBetweenBatchesMs: 50,
};

// Index idempotency_keys_expires_at_idx serves the WHERE + ORDER BY.
const DELETE_BATCH_SQL = `
  DELETE FROM idempotency_keys
  WHERE (user_id, key) IN (
    SELECT user_id, key
    FROM idempotency_keys
    WHERE expires_at < now()
    ORDER BY expires_at
    LIMIT $1
    FOR UPDATE SKIP LOCKED
  )
`;

export interface IdempotencyCleanupResult {
  deleted: number;
  outcome: OutboxRetentionOutcome;
}

/** One run; never throws (failures are counted and logged). */
export async function runIdempotencyCleanup(
  overrides: Partial<IdempotencyCleanupOptions> = {},
  shouldStop: () => boolean = () => false,
): Promise<IdempotencyCleanupResult> {
  const options = { ...IDEMPOTENCY_CLEANUP_DEFAULTS, ...overrides };
  const startedAt = performance.now();
  let deleted = 0;
  let outcome: OutboxRetentionOutcome;

  try {
    for (;;) {
      const { rowCount } = await PG.writeQuery(DELETE_BATCH_SQL, [options.batchSize]);
      const batchDeleted = rowCount ?? 0;
      deleted += batchDeleted;
      idempotencyKeysCleanupDeletedTotal.inc(batchDeleted);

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
    logger.error({ err: error, deleted }, "Idempotency key cleanup batch failed");
  }

  idempotencyKeysCleanupRunsTotal.inc({ outcome });
  if (deleted > 0 || outcome !== "completed") {
    logger.info({ deleted, outcome }, "Idempotency key cleanup run finished");
  }
  return { deleted, outcome };
}
