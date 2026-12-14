import { z } from "zod";
import type { BucketPolicy } from "../infrastructure/rate-limiter.ts";

// Rate limits of the billable endpoints (P7.5), separate from env.ts like rag.ts/rabbitmq.ts.
// Like env.ts, this module does NOT load `.env`.
//
// One number per bucket: requests per minute. It is both the burst (capacity) and the
// sustained rate (refill = perMinute / 60 per second).
// LAB: simplified — production would set burst and rate separately and derive both from
// observed traffic and the provider's quota; here the defaults are guesses for one developer.
//
// Integration tests send up to 10 concurrent review POSTs from one IP in one test (Redis is
// flushed between tests): keep RATE_LIMIT_REVIEW_PER_IP_PER_MIN ≥ 10.

const perMinute = z.coerce.number().int().min(1).max(100_000);

const RateLimitEnvSchema = z.object({
  RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN: perMinute.default(10),
  RATE_LIMIT_RAG_ANSWER_GLOBAL_PER_MIN: perMinute.default(60),
  RATE_LIMIT_REVIEW_PER_IP_PER_MIN: perMinute.default(20),
  RATE_LIMIT_REVIEW_GLOBAL_PER_MIN: perMinute.default(120),
  // Agent (P8.6): free (local Ollama) but ~25 s of GPU per request; the in-process concurrency
  // cap (AGENT_MAX_CONCURRENT) bounds load, this bounds one client. LAB: guesses.
  RATE_LIMIT_AGENT_ASK_PER_IP_PER_MIN: perMinute.default(6),
  RATE_LIMIT_AGENT_ASK_GLOBAL_PER_MIN: perMinute.default(20),
  // Login (P12.3, threat T1/T12): online guessing per IP + a global cap well below what the
  // scrypt threadpool sustains (~20 hashes/s per process, measured P12.2) — a login storm
  // must not starve other threadpool users. LAB: guesses.
  RATE_LIMIT_LOGIN_PER_IP_PER_MIN: perMinute.default(10),
  RATE_LIMIT_LOGIN_GLOBAL_PER_MIN: perMinute.default(300),
});

/** Rate-limited routes; the value is the metric label and part of the Redis key. */
export const RATE_LIMITED_ROUTES = ["rag_answer", "movie_review", "agent_ask", "auth_login"] as const;
export type RateLimitedRoute = (typeof RATE_LIMITED_ROUTES)[number];

export interface RouteLimits {
  readonly perClient: BucketPolicy;
  readonly global: BucketPolicy;
}

export type RateLimitConfig = Readonly<Record<RateLimitedRoute, RouteLimits>>;

function policy(requestsPerMinute: number): BucketPolicy {
  return Object.freeze({ capacity: requestsPerMinute, refillPerSecond: requestsPerMinute / 60 });
}

export function loadRateLimitConfig(source: NodeJS.ProcessEnv): RateLimitConfig {
  const result = RateLimitEnvSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid rate limit configuration: ${details}`);
  }

  const env = result.data;
  return Object.freeze({
    rag_answer: Object.freeze({
      perClient: policy(env.RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN),
      global: policy(env.RATE_LIMIT_RAG_ANSWER_GLOBAL_PER_MIN),
    }),
    movie_review: Object.freeze({
      perClient: policy(env.RATE_LIMIT_REVIEW_PER_IP_PER_MIN),
      global: policy(env.RATE_LIMIT_REVIEW_GLOBAL_PER_MIN),
    }),
    agent_ask: Object.freeze({
      perClient: policy(env.RATE_LIMIT_AGENT_ASK_PER_IP_PER_MIN),
      global: policy(env.RATE_LIMIT_AGENT_ASK_GLOBAL_PER_MIN),
    }),
    auth_login: Object.freeze({
      perClient: policy(env.RATE_LIMIT_LOGIN_PER_IP_PER_MIN),
      global: policy(env.RATE_LIMIT_LOGIN_GLOBAL_PER_MIN),
    }),
  });
}

export const rateLimitConfig: RateLimitConfig = loadRateLimitConfig(process.env);
