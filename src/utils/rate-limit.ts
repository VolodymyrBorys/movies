import { trace } from "@opentelemetry/api";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  rateLimitConfig,
  type RateLimitConfig,
  type RateLimitedRoute,
} from "../config/rate-limit.ts";
import { rateLimitDecisionsTotal, type RateLimitOutcome } from "../infrastructure/metrics.ts";
import {
  RateLimiter,
  rateLimitKey,
  type BucketCheck,
  type RateLimitDecision,
} from "../infrastructure/rate-limiter.ts";
import { REDIS } from "../infrastructure/redis.ts";
import { AppError } from "./errors.ts";

// Rate limiting of billable endpoints (P7.5). Two buckets per request, checked atomically:
// per client (IP) — one client can't use the whole budget; global per route — upper bound of
// spend. Mechanism and its failure modes: src/infrastructure/rate-limiter.ts.
//
// Owner decisions (2026-12-02):
// - Redis unavailable → fail-CLOSED: 503 RATE_LIMIT_UNAVAILABLE. Unbounded spend is worse
//   than an unavailable optional feature. Only these routes; readiness ignores Redis.
// - Client = the signed-in user (`user:<id>`, P12.4: every billable route requires a session)
//   or, without one (login), req.ip. LAB: behind a proxy (P10) Express needs `trust proxy`,
//   otherwise every IP-keyed client shares the proxy's bucket. The env names still say
//   PER_IP; they mean per client.
// - Mounted after request validation: an invalid request (400) spends no token.

export const apiRateLimiter = new RateLimiter((args) => REDIS.client.sendCommand([...args]));

export function rateLimit(
  route: RateLimitedRoute,
  limiter: Pick<RateLimiter, "consume"> = apiRateLimiter,
  config: RateLimitConfig = rateLimitConfig,
): RequestHandler {
  const limits = config[route];

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const checks: BucketCheck[] = [
      { key: rateLimitKey(route, clientScope(req, res)), policy: limits.perClient, cost: 1 },
      { key: rateLimitKey(route, "global"), policy: limits.global, cost: 1 },
    ];

    let decision: RateLimitDecision;
    try {
      decision = await limiter.consume(checks);
    } catch (error) {
      record(route, "error");
      next(
        new AppError("Rate limiter unavailable", {
          code: "RATE_LIMIT_UNAVAILABLE",
          statusCode: 503,
          retryable: true,
          expose: true,
          cause: error,
        }),
      );
      return;
    }

    const [clientLeft = 0, globalLeft = 0] = decision.remaining;
    // Client view only: the global budget is other clients' business.
    res.setHeader("RateLimit-Limit", String(limits.perClient.capacity));
    res.setHeader("RateLimit-Remaining", String(clientLeft));

    if (decision.allowed) {
      record(route, "allowed");
      next();
      return;
    }

    // remaining is floor(tokens) and cost is 1: < 1 ⇔ that bucket is short.
    record(route, globalLeft < 1 ? "limited_global" : "limited_client");
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    next(
      new AppError("Too many requests", {
        code: "RATE_LIMITED",
        statusCode: 429,
        retryable: true,
      }),
    );
  };
}

function clientScope(req: Request, res: Response): string {
  const userId = res.locals?.authUser?.id;
  return userId !== undefined ? `user:${userId}` : `ip:${req.ip ?? "unknown"}`;
}

function record(route: RateLimitedRoute, outcome: RateLimitOutcome): void {
  rateLimitDecisionsTotal.inc({ route, outcome });
  trace.getActiveSpan()?.setAttribute("rate_limit.outcome", outcome);
}
