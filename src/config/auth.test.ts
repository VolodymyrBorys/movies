import { describe, expect, it } from "vitest";
import { loadSessionConfig } from "./auth.ts";

describe("loadSessionConfig", () => {
  it("uses defaults: idle 30 min, absolute 12 h, touch 60 s", () => {
    expect(loadSessionConfig({})).toEqual({
      idleTtlSeconds: 1800,
      absoluteTtlSeconds: 43200,
      touchIntervalSeconds: 60,
    });
  });

  it("reads and coerces the three variables", () => {
    expect(
      loadSessionConfig({
        SESSION_IDLE_TTL_SECONDS: "600",
        SESSION_ABSOLUTE_TTL_SECONDS: "3600",
        SESSION_TOUCH_INTERVAL_SECONDS: "30",
      }),
    ).toEqual({ idleTtlSeconds: 600, absoluteTtlSeconds: 3600, touchIntervalSeconds: 30 });
  });

  it.each([
    ["touch interval ≥ idle", { SESSION_IDLE_TTL_SECONDS: "60", SESSION_TOUCH_INTERVAL_SECONDS: "60" }, /SESSION_TOUCH_INTERVAL_SECONDS/],
    ["idle > absolute", { SESSION_IDLE_TTL_SECONDS: "7200", SESSION_ABSOLUTE_TTL_SECONDS: "3600" }, /SESSION_IDLE_TTL_SECONDS/],
    ["zero", { SESSION_ABSOLUTE_TTL_SECONDS: "0" }, /SESSION_ABSOLUTE_TTL_SECONDS/],
    ["not a number", { SESSION_IDLE_TTL_SECONDS: "abc" }, /SESSION_IDLE_TTL_SECONDS/],
    ["over 30 days", { SESSION_ABSOLUTE_TTL_SECONDS: String(31 * 24 * 3600) }, /SESSION_ABSOLUTE_TTL_SECONDS/],
  ])("fails fast on %s", (_name, env, variable) => {
    expect(() => loadSessionConfig(env)).toThrow(/^Invalid session configuration: /);
    expect(() => loadSessionConfig(env)).toThrow(variable);
  });
});
