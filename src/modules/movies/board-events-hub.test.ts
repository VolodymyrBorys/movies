import { pino } from "pino";
import { describe, expect, it } from "vitest";
import {
  BoardEventsHub,
  catchUp,
  compareStreamIds,
  parseStreamTrimInfo,
  type StreamTrimInfo,
  type BoardResetReason,
  type BoardStreamReader,
  type StreamEntry,
} from "./board-events-hub.ts";

const logger = pino({ level: "silent" });
const entry = (id: string): StreamEntry => ({ id, event: { type: "removed", id: `m-${id}` } });

/** Reader whose blocking reads are resolved by the test. */
class FakeReader implements BoardStreamReader {
  last: string | null = null;
  readonly reads: { afterId: string; resolve: (e: StreamEntry[]) => void; reject: (e: Error) => void }[] = [];

  lastId(): Promise<string | null> {
    return Promise.resolve(this.last);
  }

  readAfter(afterId: string): Promise<StreamEntry[]> {
    return new Promise((resolve, reject) => this.reads.push({ afterId, resolve, reject }));
  }
}

function recorder() {
  const delivered: string[] = [];
  const resets: BoardResetReason[] = [];
  return {
    delivered,
    resets,
    subscriber: {
      deliver: (entries: readonly StreamEntry[]) => delivered.push(...entries.map((e) => e.id)),
      reset: (reason: BoardResetReason) => resets.push(reason),
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const settings = { blockMs: 10, readCount: 10, retryMs: 1 };

describe("compareStreamIds", () => {
  it.each([
    ["1-0", "2-0", -1],
    ["2-0", "1-5", 1],
    ["5-1", "5-2", -1],
    ["5-2", "5-2", 0],
    // Numeric, not lexicographic: "10" > "9".
    ["9-0", "10-0", -1],
    ["18446744073709551615-0", "18446744073709551614-9", 1],
  ])("%s vs %s → %i", (a, b, expected) => {
    expect(compareStreamIds(a, b)).toBe(expected);
  });

  it("rejects a non-id", () => {
    expect(() => compareStreamIds("abc", "1-0")).toThrow(/not a stream id/);
  });
});

describe("parseStreamTrimInfo", () => {
  // Regression (2026-12-14): node-redis 6 returned XINFO STREAM as a plain object with Redis
  // 8.10; the array-only parser threw, and the catch-up turned every resume into `reset: trimmed`.
  const fields = { length: 1, "entries-added": 3, "recorded-first-entry-id": "7-0", "max-deleted-entry-id": "0-0" };

  it("reads the plain-object reply", () => {
    expect(parseStreamTrimInfo(fields)).toEqual({ firstId: "7-0", removed: 2 });
  });

  it("reads a Map reply", () => {
    expect(parseStreamTrimInfo(new Map<string, unknown>(Object.entries(fields)))).toEqual({ firstId: "7-0", removed: 2 });
  });

  it("reads the flat RESP2 field/value array", () => {
    expect(parseStreamTrimInfo(Object.entries(fields).flat())).toEqual({ firstId: "7-0", removed: 2 });
  });

  it("does not take a VALUE that happens to equal a field name in the flat array", () => {
    const shifted = ["x", "recorded-first-entry-id", "7-0", "y", "length", 1, "entries-added", 3];
    expect(() => parseStreamTrimInfo(shifted)).toThrow(/Redis < 7/);
  });

  it("an empty, never-trimmed stream: removed 0", () => {
    expect(parseStreamTrimInfo({ length: 0, "entries-added": 0, "recorded-first-entry-id": "0-0" })).toEqual({
      firstId: "0-0",
      removed: 0,
    });
  });

  it.each([
    ["fields missing (Redis < 7)", { length: 2 }],
    ["first id not a stream id", { ...fields, "recorded-first-entry-id": "abc" }],
  ])("throws when %s", (_name, reply) => {
    expect(() => parseStreamTrimInfo(reply)).toThrow(/Redis < 7/);
  });

  it("throws on a scalar reply", () => {
    expect(() => parseStreamTrimInfo("OK")).toThrow(/unexpected reply/);
  });
});

describe("BoardEventsHub", () => {
  it("returns the stream end as cursor (0-0 for an empty stream) and reads after it", async () => {
    const reader = new FakeReader();
    const hub = new BoardEventsHub(reader, logger, settings);

    const { cursor } = await hub.attach(recorder().subscriber);
    await tick();

    expect(cursor).toBe("0-0");
    expect(reader.reads[0]?.afterId).toBe("0-0");
  });

  it("fans one read out to every subscriber and advances the cursor", async () => {
    const reader = new FakeReader();
    reader.last = "5-0";
    const hub = new BoardEventsHub(reader, logger, settings);
    const a = recorder();
    const b = recorder();
    await hub.attach(a.subscriber);
    await hub.attach(b.subscriber);
    await tick();

    expect(reader.reads).toHaveLength(1);
    reader.reads[0]!.resolve([entry("6-0"), entry("7-0")]);
    await tick();

    expect(a.delivered).toEqual(["6-0", "7-0"]);
    expect(b.delivered).toEqual(["6-0", "7-0"]);
    expect(reader.reads[1]?.afterId).toBe("7-0");
  });

  it("a late subscriber's cursor is the hub's current position: nothing before it is delivered", async () => {
    const reader = new FakeReader();
    const hub = new BoardEventsHub(reader, logger, settings);
    await hub.attach(recorder().subscriber);
    await tick();
    reader.reads[0]!.resolve([entry("1-0")]);
    await tick();

    const late = recorder();
    const { cursor } = await hub.attach(late.subscriber);
    reader.reads[1]!.resolve([entry("2-0")]);
    await tick();

    expect(cursor).toBe("1-0");
    expect(late.delivered).toEqual(["2-0"]);
  });

  it("detached subscribers get nothing; the loop stops with the last one", async () => {
    const reader = new FakeReader();
    const hub = new BoardEventsHub(reader, logger, settings);
    const a = recorder();
    const { detach } = await hub.attach(a.subscriber);
    await tick();

    detach();
    reader.reads[0]!.resolve([entry("1-0")]);
    await tick();

    expect(a.delivered).toEqual([]);
    expect(reader.reads).toHaveLength(1);
    expect(hub.size).toBe(0);
  });

  it("keeps reading after a failed read, from the same cursor", async () => {
    const reader = new FakeReader();
    const hub = new BoardEventsHub(reader, logger, settings);
    const a = recorder();
    await hub.attach(a.subscriber);
    await tick();

    reader.reads[0]!.reject(new Error("timeout"));
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(reader.reads[1]?.afterId).toBe("0-0");
    reader.reads[1]!.resolve([entry("1-0")]);
    await tick();
    expect(a.delivered).toEqual(["1-0"]);
  });

  it("on a reader reconnect: resets and drops every subscriber, ignores the in-flight read", async () => {
    const reader = new FakeReader();
    const hub = new BoardEventsHub(reader, logger, settings);
    const a = recorder();
    await hub.attach(a.subscriber);
    await tick();

    hub.onReaderReconnected();
    reader.reads[0]!.resolve([entry("1-0")]);
    await tick();

    expect(a.resets).toEqual(["redis_reconnect"]);
    expect(a.delivered).toEqual([]);
    expect(hub.size).toBe(0);
  });

  it("refuses to attach after stop", async () => {
    const hub = new BoardEventsHub(new FakeReader(), logger, settings);
    await hub.stop();
    await expect(hub.attach(recorder().subscriber)).rejects.toThrow(/stopped/);
  });
});

describe("catchUp", () => {
  const untrimmed: StreamTrimInfo = { firstId: "0-0", removed: 0 };
  const reader = (trim: StreamTrimInfo, entries: StreamEntry[]) => ({
    trimInfo: () => Promise.resolve(trim),
    range: (_after: string, _to: string, count: number) => Promise.resolve(entries.slice(0, count)),
  });

  it("returns nothing when the client is at the cursor", async () => {
    expect(await catchUp(reader(untrimmed, []), "5-0", "5-0", 10)).toEqual({ entries: [] });
  });

  it("replays the missed entries", async () => {
    const missed = [entry("6-0"), entry("7-0")];
    expect(await catchUp(reader({ firstId: "1-0", removed: 0 }, missed), "5-0", "7-0", 10)).toEqual({
      entries: missed,
    });
  });

  it("replays when only entries before Last-Event-ID were trimmed (Last-Event-ID still in the stream)", async () => {
    const missed = [entry("6-0")];
    expect(await catchUp(reader({ firstId: "5-0", removed: 4 }, missed), "5-0", "6-0", 10)).toEqual({
      entries: missed,
    });
  });

  it("replays to a client that saw `ready` on an empty stream (0-0) when nothing was trimmed", async () => {
    const missed = [entry("6-0")];
    expect(await catchUp(reader({ firstId: "6-0", removed: 0 }, missed), "0-0", "6-0", 10)).toEqual({
      entries: missed,
    });
  });

  it("resets a client from an empty stream (0-0) once anything was trimmed", async () => {
    expect(await catchUp(reader({ firstId: "8-0", removed: 2 }, []), "0-0", "9-0", 10)).toEqual({
      reset: "trimmed",
    });
  });

  it("resets when Last-Event-ID itself was trimmed (MAXLEN removes a prefix)", async () => {
    // Regression (2026-12-14): max-deleted-entry-id stays 0-0 after XTRIM, so the old check
    // replayed what was left and the client silently missed the trimmed entries.
    expect(await catchUp(reader({ firstId: "9-0", removed: 3 }, [entry("9-0")]), "5-0", "9-0", 10)).toEqual({
      reset: "trimmed",
    });
  });

  it("resets when the client is ahead of the stream (stream lost)", async () => {
    expect(await catchUp(reader(untrimmed, []), "9-0", "0-0", 10)).toEqual({ reset: "ahead" });
  });

  it("resets when more than maxCatchUp entries are missed", async () => {
    const many = ["6-0", "7-0", "8-0"].map(entry);
    expect(await catchUp(reader({ firstId: "1-0", removed: 0 }, many), "5-0", "8-0", 2)).toEqual({
      reset: "too_far",
    });
  });
});
