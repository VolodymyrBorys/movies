import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REDIS } from "../../infrastructure/redis.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../../test/integration-db.ts";
import {
  parseReviewStreamEntry,
  REVIEW_STREAM_SETTINGS,
  RedisReviewStreamSink,
  ReviewStreamWriter,
  reviewStreamKey,
  type ReviewStreamEntry,
  type ReviewStreamRedisClient,
} from "./review-stream.ts";

// Integration (live review text): the worker's writer against real Redis (test db 15) and
// the reads the SSE endpoint does — exclusive-start XRANGE, TTL, approximate MAXLEN trim.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const JOB_ID = "6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b";
const KEY = reviewStreamKey(JOB_ID);
const logger = pino({ level: "silent" });

function sink() {
  return new RedisReviewStreamSink(REDIS.client as unknown as ReviewStreamRedisClient);
}

/** Same call as the SSE controller: entries strictly after `afterId`. */
async function readAfter(afterId: string | null): Promise<ReviewStreamEntry[]> {
  const reply = await REDIS.client.xRange(KEY, afterId === null ? "-" : `(${afterId}`, "+", { COUNT: 200 });
  return (reply ?? []).flatMap(({ id, message }) => {
    const entry = parseReviewStreamEntry(id, message as Record<string, string>);
    return entry === null ? [] : [entry];
  });
}

describe("review stream on Redis", () => {
  it("writer output reads back in order; reading after an id is exclusive; the key has a TTL", async () => {
    const writer = new ReviewStreamWriter(JOB_ID, 1, sink(), logger);
    writer.onDelta("x".repeat(REVIEW_STREAM_SETTINGS.flushChars));
    writer.onDelta("tail");
    await writer.end();

    const all = await readAfter(null);
    expect(all.map(({ id: _id, ...rest }) => rest)).toEqual([
      { type: "attempt", attempt: 1 },
      { type: "delta", attempt: 1, text: "x".repeat(REVIEW_STREAM_SETTINGS.flushChars) },
      { type: "delta", attempt: 1, text: "tail" },
      { type: "end", attempt: 1 },
    ]);

    const afterSecond = await readAfter(all[1]!.id);
    expect(afterSecond.map((e) => e.id)).toEqual([all[2]!.id, all[3]!.id]);

    const ttl = await REDIS.client.ttl(KEY);
    expect(ttl).toBeGreaterThan(REVIEW_STREAM_SETTINGS.ttlSeconds - 10);
    expect(ttl).toBeLessThanOrEqual(REVIEW_STREAM_SETTINGS.ttlSeconds);
  });

  it("trims to ≈MAXLEN (approximate: whole macro nodes, never below the threshold)", async () => {
    const s = sink();
    const total = REVIEW_STREAM_SETTINGS.maxLen + 500;
    for (let i = 0; i < total; i++) {
      await s.append(KEY, { type: "delta", attempt: "1", text: String(i) });
    }

    const length = await REDIS.client.xLen(KEY);
    expect(length).toBeGreaterThanOrEqual(REVIEW_STREAM_SETTINGS.maxLen);
    expect(length).toBeLessThan(total);
  });

  it("a missing stream reads as empty (job before its first attempt, or after the TTL)", async () => {
    await expect(readAfter(null)).resolves.toEqual([]);
  });
});
