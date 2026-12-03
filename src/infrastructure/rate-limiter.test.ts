import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  RateLimiter,
  RateLimiterError,
  rateLimitKey,
  TOKEN_BUCKET_SCRIPT,
  type BucketCheck,
} from "./rate-limiter.ts";

// The Lua script itself runs only against real Redis: rate-limiter.int.test.ts.
// Here: argument encoding, EVALSHA/NOSCRIPT handling, input validation, reply parsing.

const SHA = createHash("sha1").update(TOKEN_BUCKET_SCRIPT).digest("hex");
const policy = { capacity: 5, refillPerSecond: 2 };
const checks: BucketCheck[] = [
  { key: "rl:{answer}:ip:1.2.3.4", policy, cost: 1 },
  { key: "rl:{answer}:global", policy: { capacity: 100, refillPerSecond: 0.5 }, cost: 1 },
];

/** Records commands; answers from a queue of results (an Error is thrown). */
function fakeSender(...results: unknown[]) {
  const calls: string[][] = [];
  const send = async (args: readonly string[]): Promise<unknown> => {
    calls.push([...args]);
    const next = results.shift();
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
  return { calls, send };
}

describe("RateLimiter", () => {
  it("sends EVALSHA with the keys, then capacity / refill per ms / cost per bucket", async () => {
    const { calls, send } = fakeSender([1, 0, 4, 99]);

    const decision = await new RateLimiter(send).consume(checks);

    expect(calls).toEqual([
      [
        "EVALSHA", SHA, "2",
        "rl:{answer}:ip:1.2.3.4", "rl:{answer}:global",
        "5", "0.002", "1",
        "100", "0.0005", "1",
      ],
    ]);
    expect(decision).toEqual({ allowed: true, retryAfterMs: 0, remaining: [4, 99] });
  });

  it("returns a denial with retryAfterMs", async () => {
    const { send } = fakeSender([0, 350, 0, 99]);

    await expect(new RateLimiter(send).consume(checks)).resolves.toEqual({
      allowed: false,
      retryAfterMs: 350,
      remaining: [0, 99],
    });
  });

  it("loads the script on NOSCRIPT and retries EVALSHA once", async () => {
    const { calls, send } = fakeSender(
      new Error("NOSCRIPT No matching script. Please use EVAL."),
      SHA,
      [1, 0, 4, 99],
    );

    const decision = await new RateLimiter(send).consume(checks);

    expect(calls.map((c) => c.slice(0, 2))).toEqual([
      ["EVALSHA", SHA],
      ["SCRIPT", "LOAD"],
      ["EVALSHA", SHA],
    ]);
    expect(calls[1]?.[2]).toBe(TOKEN_BUCKET_SCRIPT);
    expect(decision.allowed).toBe(true);
  });

  it("propagates other Redis errors without loading or retrying", async () => {
    const timeout = new Error("Command timeout");
    const { calls, send } = fakeSender(timeout);

    await expect(new RateLimiter(send).consume(checks)).rejects.toBe(timeout);
    expect(calls).toHaveLength(1);
  });

  it("rejects a SCRIPT LOAD answer with another SHA", async () => {
    const { send } = fakeSender(new Error("NOSCRIPT No matching script"), "deadbeef");

    await expect(new RateLimiter(send).consume(checks)).rejects.toThrow(RateLimiterError);
  });

  it.each([
    ["not an array", "OK"],
    ["wrong length", [1, 0, 4]],
    ["non-integer", [1, 0, 4.5, 99]],
    ["allowed not 0/1", [2, 0, 4, 99]],
    ["negative retry", [0, -1, 0, 99]],
  ])("rejects an unexpected reply (%s)", async (_name, reply) => {
    const { send } = fakeSender(reply);

    await expect(new RateLimiter(send).consume(checks)).rejects.toThrow(RateLimiterError);
  });

  it.each<[string, BucketCheck[]]>([
    ["no buckets", []],
    ["empty key", [{ key: "", policy, cost: 1 }]],
    ["capacity 0", [{ key: "k", policy: { capacity: 0, refillPerSecond: 1 }, cost: 1 }]],
    ["fractional capacity", [{ key: "k", policy: { capacity: 1.5, refillPerSecond: 1 }, cost: 1 }]],
    ["refill 0", [{ key: "k", policy: { capacity: 1, refillPerSecond: 0 }, cost: 1 }]],
    ["refill NaN", [{ key: "k", policy: { capacity: 1, refillPerSecond: Number.NaN }, cost: 1 }]],
    ["cost 0", [{ key: "k", policy, cost: 0 }]],
    ["cost > capacity", [{ key: "k", policy, cost: 6 }]],
  ])("rejects invalid input without calling Redis (%s)", async (_name, input) => {
    const { calls, send } = fakeSender();

    await expect(new RateLimiter(send).consume(input)).rejects.toThrow(RateLimiterError);
    expect(calls).toHaveLength(0);
  });

  it("builds keys with the route as a cluster hash tag", () => {
    expect(rateLimitKey("rag-answer", "ip:::1")).toBe("rl:{rag-answer}:ip:::1");
  });
});
