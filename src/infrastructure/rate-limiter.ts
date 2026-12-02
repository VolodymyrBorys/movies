// Token-bucket rate limiter on Redis (P7.5): one Lua script, several buckets, all-or-nothing.
//
// Why a script: "read tokens → decide → write tokens" must be atomic; as separate commands two
// API instances would both read the same count and both spend the last token. Redis runs a
// script without interleaving other commands, so the check-and-spend is one step for all
// clients. Several buckets (per client + global) are checked in the same call: if any of them
// lacks tokens, none is charged — otherwise a request rejected by the global bucket would
// still drain the client's bucket.
//
// Bucket state: hash {tokens, ts}. Tokens refill continuously (`refillPerSecond`) up to
// `capacity`; a missing key is a full bucket. Time comes from Redis `TIME`, not from the
// Node process: API instances with skewed clocks still see one timeline. The key expires once
// the bucket would be full again, so idle clients leave no state — expiry is equivalent to
// a full bucket, never a lost limit.
//
// Script loading: EVALSHA with the locally computed SHA1; on NOSCRIPT (Redis restarted or
// SCRIPT FLUSH) → SCRIPT LOAD and retry once. The script is idempotent to retry only because
// NOSCRIPT means it did not run.
//
// LAB: simplified — production would also: pick per-route limits from real traffic;
// use one hash tag per request's keys in Redis Cluster (a script's keys must share a slot;
// `rateLimitKey` already puts the route in `{...}`); decide what a replica failover does to
// recently written buckets (async replication can lose the last writes → a few extra
// requests allowed).

import { createHash } from "node:crypto";

export interface BucketPolicy {
  /** Max tokens (= max burst). */
  readonly capacity: number;
  /** Tokens added per second, continuously. */
  readonly refillPerSecond: number;
}

export interface BucketCheck {
  readonly key: string;
  readonly policy: BucketPolicy;
  /** Tokens this request spends from the bucket; ≤ capacity. */
  readonly cost: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** 0 when allowed; otherwise ms until every bucket of the request has enough tokens. */
  readonly retryAfterMs: number;
  /** Whole tokens left per bucket (same order as the checks), after charging if allowed. */
  readonly remaining: readonly number[];
}

/** Sends one raw command; the production adapter wraps `REDIS.client.sendCommand`. */
export type RedisCommandSender = (args: readonly string[]) => Promise<unknown>;

export class RateLimiterError extends Error {
  override readonly name = "RateLimiterError";
}

// KEYS[i] = bucket i. ARGV = capacity, refill per ms, cost — three per bucket, same order.
// Returns {allowed (1/0), retry_after_ms, floor(tokens_i)...}.
export const TOKEN_BUCKET_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local n = #KEYS
local tokens = {}
local allowed = 1
local retry = 0

for i = 1, n do
  local capacity = tonumber(ARGV[i * 3 - 2])
  local rate = tonumber(ARGV[i * 3 - 1])
  local cost = tonumber(ARGV[i * 3])
  local state = redis.call('HMGET', KEYS[i], 'tokens', 'ts')
  local current = tonumber(state[1])
  local ts = tonumber(state[2])
  if current == nil or ts == nil then
    current = capacity
    ts = now
  end
  -- A clock step back (failover to a host with another clock) never removes tokens.
  local elapsed = math.max(0, now - ts)
  current = math.min(capacity, current + elapsed * rate)
  tokens[i] = current
  if current < cost then
    allowed = 0
    local wait = math.ceil((cost - current) / rate)
    if wait > retry then
      retry = wait
    end
  end
end

if allowed == 1 then
  for i = 1, n do
    local capacity = tonumber(ARGV[i * 3 - 2])
    local rate = tonumber(ARGV[i * 3 - 1])
    local left = tokens[i] - tonumber(ARGV[i * 3])
    tokens[i] = left
    redis.call('HSET', KEYS[i], 'tokens', tostring(left), 'ts', tostring(now))
    -- Expire when full again (+1 s margin): a missing key means a full bucket.
    redis.call('PEXPIRE', KEYS[i], math.ceil((capacity - left) / rate) + 1000)
  end
end

local out = { allowed, retry }
for i = 1, n do
  out[#out + 1] = math.floor(tokens[i])
end
return out
`;

const SCRIPT_SHA = createHash("sha1").update(TOKEN_BUCKET_SCRIPT).digest("hex");

/** Key of one bucket. The route is a hash tag so all keys of a request share a cluster slot. */
export function rateLimitKey(route: string, scope: string): string {
  return `rl:{${route}}:${scope}`;
}

export class RateLimiter {
  private readonly send: RedisCommandSender;

  constructor(send: RedisCommandSender) {
    this.send = send;
  }

  /**
   * Charges every bucket or none. Throws RateLimiterError on invalid input or an unexpected
   * reply; Redis errors (timeout, disconnected) propagate — the caller decides fail-open or
   * fail-closed.
   */
  async consume(checks: readonly BucketCheck[]): Promise<RateLimitDecision> {
    validate(checks);
    const args = [
      String(checks.length),
      ...checks.map((c) => c.key),
      ...checks.flatMap((c) => [
        String(c.policy.capacity),
        String(c.policy.refillPerSecond / 1000),
        String(c.cost),
      ]),
    ];

    let reply: unknown;
    try {
      reply = await this.send(["EVALSHA", SCRIPT_SHA, ...args]);
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith("NOSCRIPT"))) {
        throw error;
      }
      const loaded = await this.send(["SCRIPT", "LOAD", TOKEN_BUCKET_SCRIPT]);
      if (loaded !== SCRIPT_SHA) {
        throw new RateLimiterError("SCRIPT LOAD returned an unexpected SHA");
      }
      reply = await this.send(["EVALSHA", SCRIPT_SHA, ...args]);
    }
    return parseReply(reply, checks.length);
  }
}

function validate(checks: readonly BucketCheck[]): void {
  if (checks.length === 0) {
    throw new RateLimiterError("at least one bucket is required");
  }
  for (const { key, policy, cost } of checks) {
    if (key === "") {
      throw new RateLimiterError("bucket key must not be empty");
    }
    if (!Number.isInteger(policy.capacity) || policy.capacity < 1) {
      throw new RateLimiterError(`${key}: capacity must be a positive integer`);
    }
    if (!Number.isFinite(policy.refillPerSecond) || policy.refillPerSecond <= 0) {
      throw new RateLimiterError(`${key}: refillPerSecond must be a positive number`);
    }
    // cost > capacity could never be allowed: the request would be rejected forever.
    if (!Number.isInteger(cost) || cost < 1 || cost > policy.capacity) {
      throw new RateLimiterError(`${key}: cost must be an integer in [1, capacity]`);
    }
  }
}

function parseReply(reply: unknown, buckets: number): RateLimitDecision {
  if (
    !Array.isArray(reply) ||
    reply.length !== buckets + 2 ||
    !reply.every((v) => typeof v === "number" && Number.isInteger(v))
  ) {
    throw new RateLimiterError("unexpected reply from the token bucket script");
  }
  const [allowed, retryAfterMs, ...remaining] = reply as number[];
  if ((allowed !== 0 && allowed !== 1) || retryAfterMs === undefined || retryAfterMs < 0) {
    throw new RateLimiterError("unexpected reply from the token bucket script");
  }
  return { allowed: allowed === 1, retryAfterMs, remaining };
}
