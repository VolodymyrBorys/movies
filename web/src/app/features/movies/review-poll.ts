import { InjectionToken } from '@angular/core';
import type { ReviewJob, ReviewJobStatus } from '../../core/api/api.types';

/**
 * Polling of GET /v1/review-jobs/:id. GET is idempotent and free, so it is polled; the POST that
 * creates the job is billable and rate-limited (every POST counts, P7.5) — it is sent only on a click.
 */
export interface ReviewPollConfig {
  /** First wait after the 202. */
  initialDelayMs: number;
  /** Each wait grows ×1.5 up to this cap. */
  maxDelayMs: number;
  /** Give up waiting (the job keeps running on the server) after this long. */
  maxWaitMs: number;
  /** Consecutive failed GETs (network/5xx) tolerated before polling stops with an error. */
  maxConsecutiveErrors: number;
}

export const REVIEW_POLL_CONFIG = new InjectionToken<ReviewPollConfig>('REVIEW_POLL_CONFIG', {
  providedIn: 'root',
  factory: () => ({
    initialDelayMs: 1000,
    maxDelayMs: 8000,
    maxWaitMs: 120_000,
    maxConsecutiveErrors: 3,
  }),
});

/**
 * Live review text (GET /v1/review-events/:id) before polling. false = poll only (the polling
 * specs use it; also a kill switch if the stream misbehaves behind some proxy).
 */
export const REVIEW_LIVE_TEXT = new InjectionToken<boolean>('REVIEW_LIVE_TEXT', {
  providedIn: 'root',
  factory: () => true,
});

const TERMINAL: ReadonlySet<ReviewJobStatus> = new Set(['succeeded', 'failed', 'superseded']);

export function isTerminal(job: ReviewJob): boolean {
  return TERMINAL.has(job.status);
}

/**
 * Wait before poll number `attempt` (0-based): exponential backoff with ±20 % jitter, so many open
 * tabs don't poll in lockstep. `random` is injectable for tests.
 */
export function pollDelay(
  attempt: number,
  config: ReviewPollConfig,
  random: () => number = Math.random,
): number {
  const base = Math.min(config.initialDelayMs * 1.5 ** attempt, config.maxDelayMs);
  return Math.round(base * (0.8 + 0.4 * random()));
}
