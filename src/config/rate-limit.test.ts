import { describe, expect, it } from "vitest";
import { loadRateLimitConfig } from "./rate-limit.ts";

describe("loadRateLimitConfig", () => {
  it("uses defaults: per minute = burst capacity, refill = per minute / 60", () => {
    expect(loadRateLimitConfig({})).toEqual({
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
    });
  });

  it("reads and coerces the six variables", () => {
    const config = loadRateLimitConfig({
      RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN: "3",
      RATE_LIMIT_RAG_ANSWER_GLOBAL_PER_MIN: "30",
      RATE_LIMIT_REVIEW_PER_IP_PER_MIN: "6",
      RATE_LIMIT_REVIEW_GLOBAL_PER_MIN: "600",
      RATE_LIMIT_AGENT_ASK_PER_IP_PER_MIN: "2",
      RATE_LIMIT_AGENT_ASK_GLOBAL_PER_MIN: "12",
    });

    expect(config.rag_answer.perClient).toEqual({ capacity: 3, refillPerSecond: 0.05 });
    expect(config.rag_answer.global.capacity).toBe(30);
    expect(config.movie_review.perClient.capacity).toBe(6);
    expect(config.movie_review.global).toEqual({ capacity: 600, refillPerSecond: 10 });
    expect(config.agent_ask.perClient.capacity).toBe(2);
    expect(config.agent_ask.global).toEqual({ capacity: 12, refillPerSecond: 0.2 });
  });

  it.each(["0", "-1", "1.5", "abc", "100001"])("fails fast on %s, naming the variable only", (value) => {
    expect(() => loadRateLimitConfig({ RATE_LIMIT_REVIEW_PER_IP_PER_MIN: value })).toThrow(
      /^Invalid rate limit configuration: RATE_LIMIT_REVIEW_PER_IP_PER_MIN: /,
    );
  });
});
