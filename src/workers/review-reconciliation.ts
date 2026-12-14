import type { PoolClient } from "pg";
import { setTimeout as sleep } from "node:timers/promises";
import { logger as rootLogger } from "../infrastructure/logger.ts";
import {
  reviewReconciliationRunsTotal,
  reviewReconciliationTotal,
  type OutboxRetentionOutcome,
} from "../infrastructure/metrics.ts";
import { PG } from "../infrastructure/postgres.ts";
import { insertReviewRequested } from "../modules/reviews/review-jobs.repository.ts";

// Review job reconciliation (P5.4b, owner-approved 2026-12-13). Fixes P5 review finding 1: a
// job whose broker message is gone stays queued/running forever, and the partial unique index
// blocks a new job for that movie version. Ways to lose the message: the relay dead-letters the
// outbox row (never reaches the broker), the broker dead-letters it at the quorum
// delivery-limit (repeated crashes before ack), a deleted queue.
//
// PostgreSQL can't see the broker, so "stuck" is a time heuristic: no state change
// (state_changed_at, set by every transition) for staleAfterSeconds, and for `running` also an
// expired lease. A stuck job gets a NEW review.requested through message_outbox in the same
// transaction as its row change (atomic, and the relay's confirms/retries apply) and goes back
// to queued; after maxReconciles re-enqueues it is failed instead (a new POST may then create a
// new job). `attempts` is not touched: generations stay bounded by the consumer's maxAttempts.
//
// Why a duplicate message is safe: the consumer claims under a row lock — a second copy finds
// the job running (lease_busy → retry tier) or terminal (ack), never a second generation.
//
// Races (READ COMMITTED):
// - a claim holds the row → SKIP LOCKED skips it;
// - a claim commits between this statement's snapshot and its row lock → FOR UPDATE re-checks
//   the WHERE on the new row version (state_changed_at is fresh) and drops the row;
// - this transaction holds the row first → the claim waits, then sees the new state (queued
//   with a fresh state_changed_at: it claims normally).
// The holder of an expired lease that we move back to queued can't write its outcome later:
// complete/release/fail are guarded by `locked_by = token AND status = 'running'`.
//
// LAB: simplified — the threshold can't tell a lost message from a broker backlog longer than
// staleAfterSeconds (with review prefetch 1 on Ollama, 50 queued reviews ≈ 17 min): such a job
// gets a duplicate message, and after maxReconciles runs (≥ 45 min of backlog) it is failed
// although its message would still have arrived (no extra generation; the user sees `failed`
// and can POST again). Production would also check queue depth or use a longer threshold.
// Re-enqueued messages carry no trace context (no active span in the worker loop).

const logger = rootLogger.child({ component: "review-reconciliation" });

export interface ReviewReconciliationOptions {
  /** > longest retry tier (5 min) + generation deadline (90 s) + lease (120 s). */
  staleAfterSeconds: number;
  /** Re-enqueues per job before it is failed. */
  maxReconciles: number;
  batchSize: number;
  timeBudgetMs: number;
  pauseBetweenBatchesMs: number;
}

export const REVIEW_RECONCILIATION_DEFAULTS: Readonly<ReviewReconciliationOptions> = {
  staleAfterSeconds: 15 * 60,
  maxReconciles: 3,
  batchSize: 100,
  timeBudgetMs: 30_000,
  pauseBetweenBatchesMs: 50,
};

interface StuckJobRow {
  id: string;
  movie_id: string;
  movie_version: number;
  reconcile_count: number;
}

// Partial index review_jobs_active_state_changed_at_idx serves the WHERE + ORDER BY.
const SELECT_STUCK_SQL = `
  SELECT id, movie_id, movie_version, reconcile_count
  FROM review_jobs
  WHERE status IN ('queued', 'running')
    AND state_changed_at < now() - ($1 * interval '1 second')
    AND (status = 'queued' OR locked_until < now())
  ORDER BY state_changed_at
  LIMIT $2
  FOR UPDATE SKIP LOCKED
`;

const REQUEUE_SQL = `
  UPDATE review_jobs
  SET status = 'queued',
      state_changed_at = now(),
      reconcile_count = reconcile_count + 1,
      locked_by = NULL,
      locked_until = NULL
  WHERE id = ANY($1::uuid[])
`;

const FAIL_SQL = `
  UPDATE review_jobs
  SET status = 'failed',
      state_changed_at = now(),
      finished_at = now(),
      locked_by = NULL,
      locked_until = NULL,
      last_error = $2
  WHERE id = ANY($1::uuid[])
`;

export interface ReviewReconciliationResult {
  requeued: number;
  failed: number;
  outcome: OutboxRetentionOutcome;
}

interface BatchResult {
  seen: number;
  requeuedIds: string[];
  failedIds: string[];
}

async function reconcileBatch(
  client: PoolClient,
  options: ReviewReconciliationOptions,
): Promise<BatchResult> {
  const { rows } = await client.query<StuckJobRow>(SELECT_STUCK_SQL, [
    options.staleAfterSeconds,
    options.batchSize,
  ]);

  const toFail = rows.filter((job) => job.reconcile_count >= options.maxReconciles);
  const toRequeue = rows.filter((job) => job.reconcile_count < options.maxReconciles);

  if (toFail.length > 0) {
    await client.query(FAIL_SQL, [
      toFail.map((job) => job.id),
      `reconciliation: no delivery after ${options.maxReconciles} re-enqueues`,
    ]);
  }
  if (toRequeue.length > 0) {
    await client.query(REQUEUE_SQL, [toRequeue.map((job) => job.id)]);
    for (const job of toRequeue) {
      await insertReviewRequested(client, {
        jobId: job.id,
        movieId: job.movie_id,
        movieVersion: job.movie_version,
      });
    }
  }

  return {
    seen: rows.length,
    requeuedIds: toRequeue.map((job) => job.id),
    failedIds: toFail.map((job) => job.id),
  };
}

/** One run; never throws (failures are counted and logged). */
export async function runReviewReconciliation(
  overrides: Partial<ReviewReconciliationOptions> = {},
  shouldStop: () => boolean = () => false,
): Promise<ReviewReconciliationResult> {
  const options = { ...REVIEW_RECONCILIATION_DEFAULTS, ...overrides };
  const startedAt = performance.now();
  let requeued = 0;
  let failed = 0;
  let outcome: OutboxRetentionOutcome;

  try {
    for (;;) {
      const batch = await PG.transaction((client) => reconcileBatch(client, options));
      // Counted after COMMIT only: a rolled-back batch changed nothing.
      requeued += batch.requeuedIds.length;
      failed += batch.failedIds.length;
      reviewReconciliationTotal.inc({ action: "requeued" }, batch.requeuedIds.length);
      reviewReconciliationTotal.inc({ action: "failed" }, batch.failedIds.length);
      if (batch.seen > 0) {
        // Job ids in logs (not in metric labels): the operator's way to the DLQ / outbox rows.
        logger.warn(
          { requeuedJobIds: batch.requeuedIds, failedJobIds: batch.failedIds },
          "Stuck review jobs reconciled",
        );
      }

      if (batch.seen < options.batchSize) {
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
    logger.error({ err: error, requeued, failed }, "Review reconciliation batch failed");
  }

  reviewReconciliationRunsTotal.inc({ outcome });
  if (requeued > 0 || failed > 0 || outcome !== "completed") {
    logger.info({ requeued, failed, outcome }, "Review reconciliation run finished");
  }
  return { requeued, failed, outcome };
}
