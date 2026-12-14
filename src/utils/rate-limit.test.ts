import type { NextFunction, Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BucketCheck, RateLimitDecision } from "../infrastructure/rate-limiter.ts";

// Middleware logic with a fake limiter: no Redis, no HTTP server. The Lua script is tested in
// rate-limiter.int.test.ts; the wiring on the routes in src/routes/*.test.ts (owner).

vi.mock("../infrastructure/redis.ts", () => ({ REDIS: {} }));

const { rateLimit } = await import("./rate-limit.ts");
const { rateLimitDecisionsTotal } = await import("../infrastructure/metrics.ts");
const { AppError } = await import("./errors.ts");
const { metricValue } = await import("../test/metric-value.ts");

const config = {
  rag_answer: {
    perClient: { capacity: 10, refillPerSecond: 10 / 60 },
    global: { capacity: 60, refillPerSecond: 1 },
  },
  movie_review: {
    perClient: { capacity: 20, refillPerSecond: 20 / 60 },
    global: { capacity: 120, refillPerSecond: 2 },
  },
  agent_ask: {
    perClient: { capacity: 6, refillPerSecond: 6 / 60 },
    global: { capacity: 20, refillPerSecond: 20 / 60 },
  },
  auth_login: {
    perClient: { capacity: 10, refillPerSecond: 10 / 60 },
    global: { capacity: 300, refillPerSecond: 5 },
  },
};

function fakeRes(authUserId?: string) {
  const headers = new Map<string, string>();
  const res = {
    setHeader: (name: string, value: string) => headers.set(name, value),
    locals: authUserId === undefined ? {} : { authUser: { id: authUserId, email: "u@test.io", role: "viewer" } },
  } as unknown as Response;
  return { res, headers };
}

async function run(
  consume: (checks: readonly BucketCheck[]) => Promise<RateLimitDecision>,
  req: { ip: string | undefined } = { ip: "10.0.0.1" },
  authUserId?: string,
) {
  const limiter = { consume: vi.fn(consume) };
  const { res, headers } = fakeRes(authUserId);
  const next = vi.fn<(error?: unknown) => void>();
  await rateLimit("rag_answer", limiter, config)(
    req as Request,
    res,
    next as NextFunction,
  );
  return { limiter, headers, next };
}

const decisions = (outcome: string) =>
  metricValue(rateLimitDecisionsTotal, { route: "rag_answer", outcome });

describe("rateLimit middleware", () => {
  let before: Record<string, number>;

  beforeEach(async () => {
    before = {};
    for (const o of ["allowed", "limited_client", "limited_global", "error"]) {
      before[o] = await decisions(o);
    }
  });

  const delta = async (outcome: string) => (await decisions(outcome)) - (before[outcome] ?? 0);

  it("checks a per-IP and a global bucket of the route, cost 1 each", async () => {
    const { limiter } = await run(async () => ({ allowed: true, retryAfterMs: 0, remaining: [9, 59] }));

    expect(limiter.consume).toHaveBeenCalledWith([
      { key: "rl:{rag_answer}:ip:10.0.0.1", policy: config.rag_answer.perClient, cost: 1 },
      { key: "rl:{rag_answer}:global", policy: config.rag_answer.global, cost: 1 },
    ]);
  });

  it("lets an allowed request through with the client's limit headers", async () => {
    const { headers, next } = await run(async () => ({ allowed: true, retryAfterMs: 0, remaining: [9, 59] }));

    expect(next).toHaveBeenCalledWith();
    expect(Object.fromEntries(headers)).toEqual({
      "RateLimit-Limit": "10",
      "RateLimit-Remaining": "9",
    });
    expect(await delta("allowed")).toBe(1);
  });

  it("rejects with 429 RATE_LIMITED and Retry-After rounded up to seconds", async () => {
    const { headers, next } = await run(async () => ({ allowed: false, retryAfterMs: 4_200, remaining: [0, 30] }));

    const error = next.mock.calls[0]?.[0];
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ statusCode: 429, code: "RATE_LIMITED", expose: true });
    expect(headers.get("Retry-After")).toBe("5");
    expect(headers.get("RateLimit-Remaining")).toBe("0");
    expect(await delta("limited_client")).toBe(1);
    expect(await delta("allowed")).toBe(0);
  });

  it("labels an exhausted global bucket as limited_global, with Retry-After ≥ 1 s", async () => {
    const { headers } = await run(async () => ({ allowed: false, retryAfterMs: 20, remaining: [5, 0] }));

    expect(headers.get("Retry-After")).toBe("1");
    expect(await delta("limited_global")).toBe(1);
  });

  it("labels limited_global when both buckets are short (the budget signal wins)", async () => {
    await run(async () => ({ allowed: false, retryAfterMs: 1_000, remaining: [0, 0] }));

    expect(await delta("limited_global")).toBe(1);
    expect(await delta("limited_client")).toBe(0);
  });

  it("fails closed: limiter error → 503 RATE_LIMIT_UNAVAILABLE, the request is not served", async () => {
    const cause = new Error("The client is closed");
    const { headers, next } = await run(async () => {
      throw cause;
    });

    const error = next.mock.calls[0]?.[0];
    expect(error).toMatchObject({
      statusCode: 503,
      code: "RATE_LIMIT_UNAVAILABLE",
      retryable: true,
      expose: true,
      cause,
    });
    expect(headers.size).toBe(0);
    expect(await delta("error")).toBe(1);
  });

  it("keys the client bucket on the signed-in user, not the IP (P12.4)", async () => {
    const { limiter } = await run(
      async () => ({ allowed: true, retryAfterMs: 0, remaining: [9, 59] }),
      { ip: "10.0.0.1" },
      "user-42",
    );

    expect(limiter.consume.mock.calls[0]?.[0]?.map((check) => check.key)).toEqual([
      "rl:{rag_answer}:user:user-42",
      "rl:{rag_answer}:global",
    ]);
  });

  it("uses one shared bucket when the IP is unknown", async () => {
    const { limiter } = await run(async () => ({ allowed: true, retryAfterMs: 0, remaining: [9, 59] }), { ip: undefined });

    expect(limiter.consume.mock.calls[0]?.[0]?.[0]?.key).toBe("rl:{rag_answer}:ip:unknown");
  });
});
