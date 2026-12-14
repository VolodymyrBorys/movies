import { HttpErrorResponse } from '@angular/common/http';
import type { ApiErrorBody } from './api.types';

/** Codes the UI creates itself, for failures that never reached the API's error handler. */
export const CLIENT_ERROR_CODES = {
  /** status 0: offline, DNS, connection refused, CORS, aborted. */
  network: 'NETWORK_ERROR',
  /** A response without the API's `{ error: { code, message } }` body (e.g. a proxy's HTML 502). */
  unexpected: 'UNEXPECTED_RESPONSE',
} as const;

/** Every failed /v1 call surfaces as this type (mapped by apiErrorInterceptor). */
export class ApiError extends Error {
  override readonly name = 'ApiError';

  constructor(
    /** HTTP status; 0 = no response. */
    readonly status: number,
    /** API error code (`RATE_LIMITED`, `PRECONDITION_FAILED`, ...) or a CLIENT_ERROR_CODES value. */
    readonly code: string,
    message: string,
    /** Parsed `Retry-After` in whole seconds (429/503), null when absent or malformed. */
    readonly retryAfterSeconds: number | null = null,
    /**
     * The error body's `data`, when the API sends details next to `error` (e.g. V2 uploads: 409
     * UPLOAD_INCOMPLETE lists missing parts). Untrusted shape: narrow before use.
     */
    readonly data: unknown = null,
  ) {
    super(message);
  }
}

export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null || !('error' in value)) return false;
  // `in` narrowing: no casts needed.
  const { error } = value;
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    'message' in error &&
    typeof error.message === 'string'
  );
}

/**
 * `Retry-After` is either delay-seconds or an HTTP-date (RFC 9110 §10.2.3).
 * Returns whole seconds ≥ 0, or null when absent/malformed. `now` is injectable for tests.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  // An HTTP-date always names a day/month ("Sat, 12 Dec 2026 ..."). Without this guard
  // Date.parse('-5') or Date.parse('1.5') yields a valid (absurd) date instead of "malformed".
  if (!/[A-Za-z]/.test(trimmed)) return null;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.ceil((date - now) / 1000));
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;

  if (error instanceof HttpErrorResponse) {
    const retryAfter = parseRetryAfter(error.headers.get('Retry-After'));
    if (error.status === 0) {
      return new ApiError(
        0,
        CLIENT_ERROR_CODES.network,
        'The server could not be reached',
        retryAfter,
      );
    }
    // A request with responseType 'text' (the agent stream) gets the JSON error body as a string.
    const raw: unknown = error.error;
    const body = typeof raw === 'string' ? parseJsonOrNull(raw) : raw;
    if (isApiErrorBody(body)) {
      const data = 'data' in body ? (body as { data: unknown }).data : null;
      return new ApiError(error.status, body.error.code, body.error.message, retryAfter, data);
    }
    return new ApiError(
      error.status,
      CLIENT_ERROR_CODES.unexpected,
      `Unexpected response (HTTP ${error.status})`,
      retryAfter,
    );
  }

  // Not an HTTP failure (a bug in a mapper, an aborted stream...): keep it visible, typed.
  const message = error instanceof Error ? error.message : 'Unknown error';
  return new ApiError(0, CLIENT_ERROR_CODES.unexpected, message);
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
