import type { ProgressUpdate, WatchProgress } from '../../core/api/api.types';

/**
 * Watch progress (V1.6): the player reports its position to the server so a reload, another tab
 * or another device continues where the user stopped. Server rules: one row per (user, movie);
 * within one `sessionId` a heartbeat with a lower or equal `seq` is dropped (late/retried
 * request); a new session always takes over.
 */

/** While playing, at most one heartbeat per this interval (pause/seek/leave send at once). */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/** Below this there is nothing worth resuming. */
export const MIN_RESUME_SECONDS = 5;
/** This close to the end counts as watched: start from the beginning next time. */
export const END_MARGIN_SECONDS = 15;

/** Where to offer "Continue from …", or null for a plain start. */
export function resumePosition(progress: WatchProgress | null): number | null {
  if (progress === null) return null;
  const { positionSeconds, durationSeconds } = progress;
  if (!Number.isFinite(positionSeconds) || !Number.isFinite(durationSeconds)) return null;
  if (positionSeconds < MIN_RESUME_SECONDS) return null;
  if (durationSeconds - positionSeconds <= END_MARGIN_SECONDS) return null;
  return positionSeconds;
}

/** 272.4 → "4:32"; 3725 → "1:02:05". */
export function formatPlaybackTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * Decides when to send a heartbeat and numbers them. Disarmed until the player has applied its
 * start position: before that `currentTime` is 0 (new source, resume seek pending) and reporting
 * it would overwrite the saved progress with 0.
 */
export class ProgressReporter {
  private seq = 0;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private lastSentPosition: number | null = null;
  private armed = false;

  constructor(
    private readonly send: (update: ProgressUpdate) => void,
    private readonly sessionId: string,
  ) {}

  arm(): void {
    this.armed = true;
  }

  disarm(): void {
    this.armed = false;
  }

  /** `timeupdate` while playing: throttled. */
  tick(position: number, duration: number, nowMs: number): void {
    if (nowMs - this.lastSentAt < HEARTBEAT_INTERVAL_MS) return;
    this.report(position, duration, nowMs);
  }

  /** pause, seeked, page hidden/left: send now unless the position did not change. */
  flush(position: number, duration: number, nowMs: number): void {
    if (position === this.lastSentPosition) return;
    this.report(position, duration, nowMs);
  }

  private report(position: number, duration: number, nowMs: number): void {
    if (!this.armed || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) {
      return;
    }
    const positionSeconds = Math.min(Math.max(position, 0), duration);
    this.send({
      positionSeconds,
      durationSeconds: duration,
      sessionId: this.sessionId,
      seq: this.seq,
    });
    this.seq += 1;
    this.lastSentAt = nowMs;
    this.lastSentPosition = position;
  }
}
