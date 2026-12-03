import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REDIS } from "./redis.ts";
import { RateLimiter, type BucketCheck } from "./rate-limiter.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../test/integration-db.ts";

// The token-bucket Lua script against real Redis (test db 15, flushed before each test).
// Timing: refill rates are chosen so one token takes ≥ 20 ms; waits are generous multiples.
// NOSCRIPT recovery is covered by the unit test: SCRIPT FLUSH would be server-wide.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const limiter = new RateLimiter((args) => REDIS.client.sendCommand([...args]));

function bucket(key: string, capacity: number, refillPerSecond: number, cost = 1): BucketCheck {
  return { key, policy: { capacity, refillPerSecond }, cost };
}

describe("token bucket script (real Redis)", () => {
  it("allows a burst up to capacity, then denies with a retry-after for one token", async () => {
    const check = [bucket("rl:{t}:a", 3, 1)]; // 1 token/s → 1000 ms per token

    const decisions = [];
    for (let i = 0; i < 4; i += 1) {
      decisions.push(await limiter.consume(check));
    }

    expect(decisions.map((d) => d.allowed)).toEqual([true, true, true, false]);
    expect(decisions.map((d) => d.remaining[0])).toEqual([2, 1, 0, 0]);
    const denied = decisions[3];
    // Up to a few ms have refilled since the last spend.
    expect(denied?.retryAfterMs).toBeGreaterThan(900);
    expect(denied?.retryAfterMs).toBeLessThanOrEqual(1000);
  });

  it("refills over time, never above capacity", async () => {
    const check = [bucket("rl:{t}:b", 2, 50)]; // 20 ms per token
    await limiter.consume(check);
    await limiter.consume(check);
    expect((await limiter.consume(check)).allowed).toBe(false);

    await sleep(200); // would be 10 tokens without the cap

    const next = await limiter.consume(check);
    expect(next.allowed).toBe(true);
    expect(next.remaining).toEqual([1]); // capped at 2, minus 1
  });

  it("charges a cost > 1 and reports the wait for the whole cost", async () => {
    const check = [bucket("rl:{t}:c", 10, 1, 4)];

    expect((await limiter.consume(check)).remaining).toEqual([6]);
    expect((await limiter.consume(check)).remaining).toEqual([2]);
    const denied = await limiter.consume(check);

    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(1900); // 2 missing tokens at 1/s
    expect(denied.retryAfterMs).toBeLessThanOrEqual(2000);
  });

  it("is all-or-nothing across buckets: a denied request charges no bucket", async () => {
    const client = bucket("rl:{t}:client", 5, 1);
    const global = bucket("rl:{t}:global", 1, 1);
    expect((await limiter.consume([client, global])).allowed).toBe(true);

    const denied = await limiter.consume([client, global]);

    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toEqual([4, 0]);
    // The client bucket kept its 4 tokens.
    expect((await limiter.consume([client])).remaining).toEqual([3]);
  });

  it("allows exactly capacity under concurrent requests (atomic check-and-spend)", async () => {
    const check = [bucket("rl:{t}:d", 10, 0.001)]; // no meaningful refill during the test

    const decisions = await Promise.all(
      Array.from({ length: 50 }, () => limiter.consume(check)),
    );

    expect(decisions.filter((d) => d.allowed)).toHaveLength(10);
  });

  it("stores {tokens, ts} and expires the key when the bucket would be full again", async () => {
    await limiter.consume([bucket("rl:{t}:e", 4, 2)]); // 1 token missing → full in 500 ms

    const state = await REDIS.client.hGetAll("rl:{t}:e");
    const pttl = await REDIS.client.pTTL("rl:{t}:e");

    expect(Number(state.tokens)).toBe(3);
    expect(Number(state.ts)).toBeGreaterThan(0);
    expect(pttl).toBeGreaterThan(1000); // 500 ms + 1 s margin, minus elapsed
    expect(pttl).toBeLessThanOrEqual(1500);
  });

  it("does not write state for a denied request", async () => {
    const check = [bucket("rl:{t}:f", 1, 0.001)];
    await limiter.consume(check);
    const before = await REDIS.client.hGetAll("rl:{t}:f");

    expect((await limiter.consume(check)).allowed).toBe(false);

    expect(await REDIS.client.hGetAll("rl:{t}:f")).toEqual(before);
  });
});
