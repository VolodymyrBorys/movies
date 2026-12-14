import { describe, expect, it } from "vitest";

import { HeartbeatMonitor, isHeartbeat } from "./heartbeat-monitor.ts";

const S = 1_000;

describe("HeartbeatMonitor", () => {
  it("waiting → ok on the first beat, no repeated transition for further beats", () => {
    const monitor = new HeartbeatMonitor(0, 180 * S);

    expect(monitor.beat(10 * S)).toEqual({ from: "waiting", to: "ok", at: 10 * S, silentForMs: 10 * S });
    expect(monitor.beat(70 * S)).toBeNull();
    expect(monitor.snapshot()).toMatchObject({ state: "ok", lastBeatAt: 70 * S, beats: 2 });
  });

  it("ok → missing only after more than the timeout without a beat", () => {
    const monitor = new HeartbeatMonitor(0, 180 * S);
    monitor.beat(0);

    expect(monitor.check(180 * S)).toBeNull(); // exactly the timeout: not yet
    expect(monitor.check(181 * S)).toEqual({ from: "ok", to: "missing", at: 181 * S, silentForMs: 181 * S });
    expect(monitor.check(300 * S)).toBeNull(); // alarm once per outage, not on every check
  });

  it("missing → ok when beats come back, reporting how long it was silent", () => {
    const monitor = new HeartbeatMonitor(0, 180 * S);
    monitor.beat(0);
    monitor.check(200 * S);

    expect(monitor.beat(420 * S)).toEqual({ from: "missing", to: "ok", at: 420 * S, silentForMs: 420 * S });
  });

  it("alarms when no beat ever arrives (misrouted webhook must not look healthy)", () => {
    const monitor = new HeartbeatMonitor(1_000 * S, 180 * S);

    expect(monitor.check(1_100 * S)).toBeNull();
    expect(monitor.check(1_181 * S)).toMatchObject({ from: "waiting", to: "missing", silentForMs: 181 * S });
  });

  it("rejects a non-positive timeout", () => {
    expect(() => new HeartbeatMonitor(0, 0)).toThrow();
  });
});

describe("isHeartbeat", () => {
  const payload = (alerts: unknown[]) => ({ version: "4", status: "firing", alerts });

  it("accepts an Alertmanager webhook with a firing Watchdog", () => {
    expect(isHeartbeat(payload([{ status: "firing", labels: { alertname: "Watchdog", severity: "none" } }]))).toBe(
      true,
    );
  });

  it("ignores resolved Watchdogs, other alerts and malformed bodies", () => {
    expect(isHeartbeat(payload([{ status: "resolved", labels: { alertname: "Watchdog" } }]))).toBe(false);
    expect(isHeartbeat(payload([{ status: "firing", labels: { alertname: "RedisDown" } }]))).toBe(false);
    expect(isHeartbeat(payload([]))).toBe(false);
    expect(isHeartbeat({ alerts: "nope" })).toBe(false);
    expect(isHeartbeat(null)).toBe(false);
    expect(isHeartbeat("Watchdog")).toBe(false);
  });
});
