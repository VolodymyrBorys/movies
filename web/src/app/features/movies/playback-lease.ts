import type { Playback } from '../../core/api/api.types';

/**
 * A presigned playback URL with its deadline on THIS browser's clock (V1-c).
 *
 * The deadline is computed from `expiresInSeconds` and the moment the response arrived, not from
 * the server's `expiresAt`: a laptop clock a few minutes off would otherwise make every URL look
 * expired (refresh loop) or never expired. The response's transit time makes the local deadline
 * slightly LATE, so a safety margin is subtracted when deciding.
 */
export interface PlaybackLease {
  url: string;
  /** `Date.now()` scale. */
  expiresAtMs: number;
}

/** Treat a URL as expired this long before its deadline (transit time + clock granularity). */
export const PLAYBACK_EXPIRY_MARGIN_MS = 5_000;

/**
 * Refreshes allowed without the video making progress in between. Bounds the loop when every new
 * URL fails too (e.g. the API's media secret does not match object storage → every URL is 403).
 */
export const MAX_REFRESHES_WITHOUT_PROGRESS = 2;

export function leaseFromPlayback(playback: Playback, receivedAtMs: number): PlaybackLease {
  return { url: playback.url, expiresAtMs: receivedAtMs + playback.expiresInSeconds * 1000 };
}

export function isLeaseExpired(lease: PlaybackLease, nowMs: number): boolean {
  return nowMs >= lease.expiresAtMs - PLAYBACK_EXPIRY_MARGIN_MS;
}

/**
 * What to do when the <video> element reports an error. The element never exposes the HTTP status
 * (a 403 from object storage looks like MEDIA_ERR_NETWORK or MEDIA_ERR_SRC_NOT_SUPPORTED), so
 * expiry is inferred from the clock:
 * - URL expired (or about to) → fetch a new one and resume at the same position;
 * - URL still valid → a real failure (network, missing object, bad signature): show it, offer a
 *   manual retry instead of looping.
 */
export function onPlaybackError(
  lease: PlaybackLease,
  nowMs: number,
  refreshesWithoutProgress: number,
): 'refresh' | 'fail' {
  if (refreshesWithoutProgress >= MAX_REFRESHES_WITHOUT_PROGRESS) return 'fail';
  return isLeaseExpired(lease, nowMs) ? 'refresh' : 'fail';
}
