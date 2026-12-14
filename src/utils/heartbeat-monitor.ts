import { z } from "zod";

// P1.3 dead man's switch: state machine + payload check for `scripts/deadman.ts`. Pure (time is
// passed in), so the alarm logic is tested without sockets or timers.

export type HeartbeatState = "waiting" | "ok" | "missing";

export interface HeartbeatTransition {
  from: HeartbeatState;
  to: HeartbeatState;
  at: number;
  /** Time since the last beat (or since start when none arrived yet). */
  silentForMs: number;
}

export class HeartbeatMonitor {
  private state: HeartbeatState = "waiting";
  private lastBeatAt: number | null = null;
  private beats = 0;
  // Plain fields, not constructor parameter properties: Node's type stripping rejects those.
  private readonly startedAt: number;
  private readonly timeoutMs: number;

  constructor(startedAt: number, timeoutMs: number) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs must be > 0");
    this.startedAt = startedAt;
    this.timeoutMs = timeoutMs;
  }

  /** A valid heartbeat arrived. Returns a transition when the state changed. */
  beat(now: number): HeartbeatTransition | null {
    const silentForMs = now - (this.lastBeatAt ?? this.startedAt);
    this.lastBeatAt = now;
    this.beats += 1;
    return this.moveTo("ok", now, silentForMs);
  }

  /** Periodic check. "missing" once nothing arrived for longer than the timeout — also when
   * no beat ever arrived since start (a receiver that never hears anything must alarm too). */
  check(now: number): HeartbeatTransition | null {
    const silentForMs = now - (this.lastBeatAt ?? this.startedAt);
    if (silentForMs <= this.timeoutMs) return null;
    return this.moveTo("missing", now, silentForMs);
  }

  snapshot(): { state: HeartbeatState; lastBeatAt: number | null; beats: number; timeoutMs: number } {
    return { state: this.state, lastBeatAt: this.lastBeatAt, beats: this.beats, timeoutMs: this.timeoutMs };
  }

  private moveTo(to: HeartbeatState, at: number, silentForMs: number): HeartbeatTransition | null {
    if (this.state === to) return null;
    const transition = { from: this.state, to, at, silentForMs };
    this.state = to;
    return transition;
  }
}

// Alertmanager webhook payload (version 4), only the fields the check needs.
const webhookSchema = z.object({
  version: z.string(),
  alerts: z.array(
    z.object({
      status: z.string(),
      labels: z.record(z.string(), z.string()),
    }),
  ),
});

/** True when the body is an Alertmanager webhook carrying a firing alert with this name. */
export function isHeartbeat(body: unknown, alertname = "Watchdog"): boolean {
  const parsed = webhookSchema.safeParse(body);
  if (!parsed.success) return false;
  return parsed.data.alerts.some((alert) => alert.status === "firing" && alert.labels["alertname"] === alertname);
}
