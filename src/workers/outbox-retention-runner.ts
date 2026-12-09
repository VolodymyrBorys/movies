import { setTimeout as sleep } from "node:timers/promises";
import { runOutboxRetention } from "./outbox-retention.ts";

// Periodic outbox retention in the worker process (one replica; several would be safe —
// SKIP LOCKED — but wasteful). First run right after start, then every intervalMs.
// LAB: simplified — fixed interval, no jitter between replicas, no leader election.

const intervalMs = 10 * 60_000;

let stopping = false;
let wakeUp: AbortController | null = null;
let runnerPromise: Promise<void> | null = null;

async function runLoop(): Promise<void> {
  while (!stopping) {
    await runOutboxRetention({}, () => stopping);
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
