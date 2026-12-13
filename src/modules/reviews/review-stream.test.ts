import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewStreamPublishTotal } from "../../infrastructure/metrics.ts";
import { metricValue } from "../../test/metric-value.ts";
import {
  parseReviewStreamEntry,
  REVIEW_STREAM_SETTINGS,
  RedisReviewStreamSink,
  ReviewStreamWriter,
  reviewStreamKey,
  type ReviewStreamRedisClient,
  type ReviewStreamSink,
} from "./review-stream.ts";

const JOB_ID = "6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b";
const logger = pino({ level: "silent" });

class FakeSink implements ReviewStreamSink {
  isReady = true;
  readonly appended: Record<string, string>[] = [];
  failWith: Error | null = null;

  async append(key: string, fields: Record<string, string>): Promise<void> {
    expect(key).toBe(reviewStreamKey(JOB_ID));
    if (this.failWith) throw this.failWith;
    this.appended.push(fields);
  }
}

const published = (outcome: string) => metricValue(reviewStreamPublishTotal, { outcome });

describe("parseReviewStreamEntry", () => {
  it.each([
    [{ type: "attempt", attempt: "2" }, { id: "1-0", type: "attempt", attempt: 2 }],
    [{ type: "delta", attempt: "1", text: "Hi" }, { id: "1-0", type: "delta", attempt: 1, text: "Hi" }],
    [{ type: "end", attempt: "1" }, { id: "1-0", type: "end", attempt: 1 }],
  ])("parses %o", (fields, expected) => {
    expect(parseReviewStreamEntry("1-0", fields)).toEqual(expected);
  });

  it.each([
    [{ type: "delta", attempt: "1" }],
    [{ type: "attempt", attempt: "0" }],
    [{ type: "attempt", attempt: "x" }],
    [{ type: "other", attempt: "1" }],
    [{}],
  ])("ignores what this version did not write: %o", (fields) => {
    expect(parseReviewStreamEntry("1-0", fields)).toBeNull();
  });
});

describe("ReviewStreamWriter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes attempt, batched deltas and end in order", async () => {
    const sink = new FakeSink();
    const writer = new ReviewStreamWriter(JOB_ID, 2, sink, logger);

    writer.onDelta("Hello");
    writer.onDelta(", ");
    await vi.advanceTimersByTimeAsync(REVIEW_STREAM_SETTINGS.flushMs);
    writer.onDelta("world");
    await writer.end();

    expect(sink.appended).toEqual([
      { type: "attempt", attempt: "2" },
      { type: "delta", attempt: "2", text: "Hello, " },
      { type: "delta", attempt: "2", text: "world" },
      { type: "end", attempt: "2" },
    ]);
  });

  it("flushes at once when the buffer reaches flushChars", async () => {
    const sink = new FakeSink();
    const writer = new ReviewStreamWriter(JOB_ID, 1, sink, logger);

    writer.onDelta("x".repeat(REVIEW_STREAM_SETTINGS.flushChars));
    await vi.advanceTimersByTimeAsync(0);

    expect(sink.appended).toEqual([
      { type: "attempt", attempt: "1" },
      { type: "delta", attempt: "1", text: "x".repeat(REVIEW_STREAM_SETTINGS.flushChars) },
    ]);
  });

  it("ignores deltas after end and a second end", async () => {
    const sink = new FakeSink();
    const writer = new ReviewStreamWriter(JOB_ID, 1, sink, logger);

    await writer.end();
    writer.onDelta("late");
    await writer.end();
    await vi.advanceTimersByTimeAsync(REVIEW_STREAM_SETTINGS.flushMs);

    expect(sink.appended).toEqual([
      { type: "attempt", attempt: "1" },
      { type: "end", attempt: "1" },
    ]);
  });

  it("skips appends while Redis is not connected, without throwing", async () => {
    const sink = new FakeSink();
    sink.isReady = false;
    const before = await published("skipped");

    const writer = new ReviewStreamWriter(JOB_ID, 1, sink, logger);
    writer.onDelta("text");
    await expect(writer.end()).resolves.toBeUndefined();

    expect(sink.appended).toEqual([]);
    expect((await published("skipped")) - before).toBe(3);
  });

  it("counts failed appends, keeps going and warns once per attempt", async () => {
    const sink = new FakeSink();
    sink.failWith = new Error("TimeoutReadError");
    const warn = vi.fn();
    const before = await published("error");

    const writer = new ReviewStreamWriter(JOB_ID, 1, sink, { warn } as unknown as pino.Logger);
    writer.onDelta("text");
    await expect(writer.end()).resolves.toBeUndefined();

    expect((await published("error")) - before).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("RedisReviewStreamSink", () => {
  it("appends with approximate MAXLEN trim and refreshes the TTL in one MULTI", async () => {
    const commands: unknown[][] = [];
    const multi = {
      xAdd: (...args: unknown[]) => commands.push(["xAdd", ...args]),
      expire: (...args: unknown[]) => commands.push(["expire", ...args]),
      exec: async () => commands.push(["exec"]),
    };
    const client = { isReady: true, multi: () => multi } as unknown as ReviewStreamRedisClient;

    await new RedisReviewStreamSink(client).append("k", { type: "end", attempt: "1" });

    expect(commands).toEqual([
      [
        "xAdd",
        "k",
        "*",
        { type: "end", attempt: "1" },
        { TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: REVIEW_STREAM_SETTINGS.maxLen } },
      ],
      ["expire", "k", REVIEW_STREAM_SETTINGS.ttlSeconds],
      ["exec"],
    ]);
  });
});
