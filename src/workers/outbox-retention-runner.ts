import { setTimeout as sleep } from "node:timers/promises";
import { runIdempotencyCleanup } from "./idempotency-cleanup.ts";
import { runMediaUploadCleanup } from "./media-upload-cleanup.ts";
import { runOutboxRetention } from "./outbox-retention.ts";
import { runReviewReconciliation } from "./review-reconciliation.ts";
import { runSessionCleanup } from "./session-cleanup.ts";

// Periodic outbox retention in the worker process (one replica; several would be safe —
// SKIP LOCKED — but wasteful). First run right after start, then every intervalMs.
// LAB: simplified — fixed interval, no jitter between replicas, no leader election.
// P12.6: the same loop also deletes expired sessions (session-cleanup.ts) — same cadence and
// batching; a separate timer would add a second shutdown path for no benefit.
// P10.7 d: and expired idempotency keys (idempotency-cleanup.ts), for the same reason.
// P5.4b: and stuck review jobs (review-reconciliation.ts). Detection latency ≤ staleness
// threshold (15 min) + this interval.
// V2: and stale video uploads (media-upload-cleanup.ts, uploading > 24 h → aborted).

const intervalMs = 10 * 60_000;

let stopping = false;
let wakeUp: AbortController | null = null;
let runnerPromise: Promise<void> | null = null;

async function runLoop(): Promise<void> {
  while (!stopping) {
    await runOutboxRetention({}, () => stopping);
    if (!stopping) await runSessionCleanup({}, () => stopping);
    if (!stopping) await runIdempotencyCleanup({}, () => stopping);
    if (!stopping) await runReviewReconciliation({}, () => stopping);
    if (!stopping) await runMediaUploadCleanup({}, () => stopping);
    if (stopping) break;

    wakeUp = new AbortController();
    try {
      await sleep(intervalMs, undefined, { signal: wakeUp.signal });
    } catch {
      // Aborted by stopOutboxRetention(): fall through to the loop condition.
    }
  }
}

export function startOutboxRetention(): void {
  if (runnerPromise !== null) return;

  stopping = false;
  runnerPromise = runLoop();
}

/** Stops after the current batch (one DELETE of at most batchSize rows). */
export async function stopOutboxRetention(): Promise<void> {
  stopping = true;
  wakeUp?.abort();

  if (runnerPromise !== null) {
    await runnerPromise;
    runnerPromise = null;
  }
}
