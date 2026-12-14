import { InjectionToken } from '@angular/core';
import { ApiError } from '../../core/api/api-error';

/**
 * Retries of the status PATCH (P10.7 f). Safe only because every attempt carries the same
 * `Idempotency-Key` with the same body and `If-Match`: if an earlier attempt committed, the
 * server replays its stored 200 (header `Idempotent-Replayed: true`) instead of writing again or
 * answering 412 to our own change. Without the key a retry could apply the change twice.
 */
export interface SaveRetryConfig {
  /** Automatic retries after the first attempt; then the user gets a "Retry" button. */
  retries: number;
  /** Wait before retry n (1-based): base × 2^(n-1), capped, ±20 % jitter. */
  baseDelayMs: number;
  maxDelayMs: number;
}

export const SAVE_RETRY_CONFIG = new InjectionToken<SaveRetryConfig>('SAVE_RETRY_CONFIG', {
  providedIn: 'root',
  factory: () => ({ retries: 2, baseDelayMs: 500, maxDelayMs: 4000 }),
});

/**
 * The outcome is unknown or the server asked to come back: network failure (status 0, also a
 * timeout at the edge), 5xx — incl. 503 RESOURCE_LOCKED (a duplicate waited for an in-flight
 * attempt with the same key) and 504. Everything else is a definite answer (412, 404, 403, 400,
 * 422) and is never retried.
 */
export function isUncertainSaveError(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 0 || error.status >= 500);
}

/** `Retry-After` wins when the server sent one (within the cap); `random` is injectable for tests. */
export function saveRetryDelay(
  retry: number,
  error: ApiError,
  config: SaveRetryConfig,
  random: () => number = Math.random,
): number {
  if (error.retryAfterSeconds !== null) {
    return Math.min(error.retryAfterSeconds * 1000, config.maxDelayMs);
  }
  const base = Math.min(config.baseDelayMs * 2 ** (retry - 1), config.maxDelayMs);
  return Math.round(base * (0.8 + 0.4 * random()));
}

/** Printable ASCII, 36 chars: within the server's 1–255 `[!-~]` rule. */
export function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}
