import { setTimeout as sleep } from "node:timers/promises";
import { logger as rootLogger } from "../infrastructure/logger.ts";
import {
  authSessionsCleanupDeletedTotal,
  authSessionsCleanupRunsTotal,
  type OutboxRetentionOutcome,
} from "../infrastructure/metrics.ts";
import { PG } from "../infrastructure/postgres.ts";

// Session cleanup (P12.6): deletes sessions past their ABSOLUTE expiry, in small batches, each
// its own autocommit statement — same shape as outbox retention (P3.1c), run by the same
// worker loop (outbox-retention-runner.ts).
//
// Only `expires_at < now()`: that is what the index app_sessions_expires_at_idx serves.
// Idle-expired sessions are already rejected on every request and are deleted here once their
// absolute expiry passes (≤ SESSION_ABSOLUTE_TTL_SECONDS later) — no second index for them.
// A session past expires_at can never become valid again, so deleting it changes no behavior:
// this is storage hygiene, not security (expiry is enforced in the lookup query).
// SKIP LOCKED: never waits for a login touching or a CLI revoking the same row.

const logger = rootLogger.child({ component: "session-cleanup" });

export interface SessionCleanupOptions {
  batchSize: number;
  timeBudgetMs: number;
  pauseBetweenBatchesMs: number;
}

export const SESSION_CLEANUP_DEFAULTS: Readonly<SessionCleanupOptions> = {
  batchSize: 1000,
  timeBudgetMs: 30_000,
  pauseBetweenBatchesMs: 50,
};

const DELETE_BATCH_SQL = `
  DELETE FROM app_sessions
  WHERE token_hash IN (
    SELECT token_hash
    FROM app_sessions
    WHERE expires_at < now()
    ORDER BY expires_at
    LIMIT $1
    FOR UPDATE SKIP LOCKED
  )
`;

export interface SessionCleanupResult {
  deleted: number;
  outcome: OutboxRetentionOutcome;
}

/** One run; never throws (failures are counted and logged). */
export async function runSessionCleanup(
  overrides: Partial<SessionCleanupOptions> = {},
  shouldStop: () => boolean = () => false,
): Promise<SessionCleanupResult> {
  const options = { ...SESSION_CLEANUP_DEFAULTS, ...overrides };
  const startedAt = performance.now();
  let deleted = 0;
  let outcome: OutboxRetentionOutcome;

  try {
    for (;;) {
      const { rowCount } = await PG.writeQuery(DELETE_BATCH_SQL, [options.batchSize]);
      const batchDeleted = rowCount ?? 0;
      deleted += batchDeleted;
      authSessionsCleanupDeletedTotal.inc(batchDeleted);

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
    logger.error({ err: error, deleted }, "Session cleanup batch failed");
  }

  authSessionsCleanupRunsTotal.inc({ outcome });
  if (deleted > 0 || outcome !== "completed") {
    logger.info({ deleted, outcome }, "Session cleanup run finished");
  }
  return { deleted, outcome };
}
