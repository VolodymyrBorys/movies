// In-process cap on concurrent agent runs (P8.6). A run keeps the local Ollama busy for
// ~25 s (P8.5: p50 24 s); a second concurrent run roughly doubles both latencies and pushes
// them toward the 150 s deadline. Over the cap the request is refused at once (503 +
// Retry-After) instead of queued: a queue would only move the wait into the deadline.
//
// LAB: simplified — the count is per API process. With several replicas the real bound is
// replicas × max; production would use a shared semaphore (e.g. Redis, like the rate
// limiter) or a queue in front of the model server.

export class ConcurrencyGate {
  private active = 0;
  readonly max: number;

  constructor(max: number) {
    this.max = max;
    if (!Number.isInteger(max) || max < 1) throw new RangeError("max must be a positive integer");
  }

  get inFlight(): number {
    return this.active;
  }

  /** A release function, or null when full. Release is idempotent. */
  tryAcquire(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
    };
  }
}
