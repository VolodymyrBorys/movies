import { setTimeout as sleep } from "node:timers/promises";
import { logger as rootLogger } from "../infrastructure/logger.ts";
import {
  mediaUploadCleanupAbortedTotal,
  mediaUploadCleanupRunsTotal,
  type OutboxRetentionOutcome,
} from "../infrastructure/metrics.ts";
import { PG } from "../infrastructure/postgres.ts";

// Stale-upload cleanup (V2): uploads still `uploading` 24 h after they started are marked
// `aborted`, in small batches — same shape as session/idempotency cleanup, run by the same worker
// loop (outbox-retention-runner.ts).
//
// DB only, no object-storage call (the worker has no media credentials): MinIO itself removes
// incomplete multipart uploads after its stale-upload expiry (`api stale_uploads_expiry`, 24 h by
// default). If a user completes one of these later, complete finds the row `aborted` → 409.
// LAB: simplified — production would abort the S3 upload here too (AbortMultipartUpload with a
// writer identity) instead of relying on the store's own expiry, and align the two windows.
//
// Races (READ COMMITTED): a complete/abort holding the row → SKIP LOCKED skips it; one that
// committed first → FOR UPDATE re-checks `status = 'uploading'` on the new version and drops it.

const logger = rootLogger.child({ component: "media-upload-cleanup" });

export interface MediaUploadCleanupOptions {
  batchSize: number;
  timeBudgetMs: number;
  pauseBetweenBatchesMs: number;
  staleAfterSeconds: number;
}

export const MEDIA_UPLOAD_CLEANUP_DEFAULTS: Readonly<MediaUploadCleanupOptions> = {
  batchSize: 100,
  timeBudgetMs: 30_000,
  pauseBetweenBatchesMs: 50,
  staleAfterSeconds: 24 * 3600,
};

// Partial index media_assets_uploading_idx (state_changed_at) WHERE status = 'uploading'.
const ABORT_BATCH_SQL = `
  UPDATE media_assets
  SET status = 'aborted', upload_id = NULL, state_changed_at = now()
  WHERE id IN (
    SELECT id
    FROM media_assets
    WHERE status = 'uploading'
      AND state_changed_at < now() - make_interval(secs => $2)
    ORDER BY state_changed_at
    LIMIT $1
    FOR UPDATE SKIP LOCKED
  )
`;

export interface MediaUploadCleanupResult {
  aborted: number;
  outcome: OutboxRetentionOutcome;
}

/** One run; never throws (failures are counted and logged). */
export async function runMediaUploadCleanup(
  overrides: Partial<MediaUploadCleanupOptions> = {},
  shouldStop: () => boolean = () => false,
): Promise<MediaUploadCleanupResult> {
  const options = { ...MEDIA_UPLOAD_CLEANUP_DEFAULTS, ...overrides };
  const startedAt = performance.now();
  let aborted = 0;
  let outcome: OutboxRetentionOutcome;

  try {
    for (;;) {
      const { rowCount } = await PG.writeQuery(ABORT_BATCH_SQL, [
        options.batchSize,
        options.staleAfterSeconds,
      ]);
      const batch = rowCount ?? 0;
      aborted += batch;
      mediaUploadCleanupAbortedTotal.inc(batch);

      if (batch < options.batchSize) {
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
    logger.error({ err: error, aborted }, "Stale upload cleanup batch failed");
  }

  mediaUploadCleanupRunsTotal.inc({ outcome });
  if (aborted > 0 || outcome !== "completed") {
    logger.info({ aborted, outcome }, "Stale upload cleanup run finished");
  }
  return { aborted, outcome };
}
