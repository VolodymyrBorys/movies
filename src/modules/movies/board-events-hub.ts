import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { BoardEvent } from "./board-events.ts";

// Live board B2 (2026-12-14): ONE blocking reader per API process fans the stream
// movies:board:events (written by B1) out to every open SSE connection of this process.
// Redis load is one XREAD per process, not one poll per viewer (review-events.ts polls per
// connection; its LAB note names this as the production shape).
//
// Ordering guarantee per connection, without gaps or duplicates:
//   attach() adds the subscriber and returns the hub's cursor H in the same synchronous step,
//   so every later delivery holds only entries with id > H. The connection replays
//   (Last-Event-ID, H] from the shared client (catch-up), then forwards live entries.
// When that is impossible the connection gets `reset` and the client reloads the board:
//   trimmed — an entry newer than Last-Event-ID was removed by the MAXLEN trim;
//   ahead   — Last-Event-ID is newer than the stream's end (stream lost: Redis restarted empty);
//   too_far — more than maxCatchUp entries missed (a reload is cheaper than the replay);
//   redis_reconnect — the reader reconnected: entries may have been lost with a crashed Redis
//                     (same reasoning as the list version bump on every reconnect, P4.5).
//   catchup_failed — reading the missed entries (XINFO / XRANGE) failed: a gap can't be ruled out.

export const BOARD_SSE_SETTINGS = Object.freeze({
  /** XREAD BLOCK; the reader's command timeout is set above it. */
  blockMs: 5_000,
  readCount: 200,
  /** Wait after a failed read before the next one. */
  retryMs: 1_000,
  /** Server-side close; < the edge route timeout (160 s, rule `events`). Jittered ±10 %. */
  lifetimeMs: 120_000,
  heartbeatMs: 15_000,
  /** Per process (LAB: simplified — replicas × this overall). */
  maxConnections: 200,
  maxCatchUp: 1_000,
  /** A client that doesn't read: close it once this much is buffered for it. */
  maxBufferedBytes: 256 * 1024,
  /** SSE `retry:` hint for the client's reconnect delay. */
  clientRetryMs: 3_000,
});

export interface StreamEntry {
  id: string;
  event: BoardEvent;
}

export type BoardResetReason = "trimmed" | "ahead" | "too_far" | "redis_reconnect" | "catchup_failed";

/** Redis entry id "<ms>-<seq>". */
const STREAM_ID = /^(\d{1,20})-(\d{1,20})$/;

export function isStreamId(value: string): boolean {
  return STREAM_ID.test(value);
}

export function compareStreamIds(a: string, b: string): number {
  const ma = STREAM_ID.exec(a);
  const mb = STREAM_ID.exec(b);
  if (ma === null || mb === null) throw new Error(`not a stream id: ${ma === null ? a : b}`);
  const [msA, seqA, msB, seqB] = [ma[1], ma[2], mb[1], mb[2]].map((part) => BigInt(part ?? "0"));
  if (msA !== msB) return msA! < msB! ? -1 : 1;
  if (seqA !== seqB) return seqA! < seqB! ? -1 : 1;
  return 0;
}

/** The dedicated blocking connection. */
export interface BoardStreamReader {
  /** Id of the newest entry, or null for an empty / missing stream. */
  lastId(): Promise<string | null>;
  /** XREAD BLOCK blockMs COUNT count STREAMS key afterId: entries with id > afterId. */
  readAfter(afterId: string, blockMs: number, count: number): Promise<StreamEntry[]>;
}

export interface BoardSubscriber {
  deliver(entries: readonly StreamEntry[]): void;
  reset(reason: BoardResetReason): void;
}

/** An empty stream starts at 0-0: every real id is greater. */
export const EMPTY_STREAM_ID = "0-0";

export class BoardEventsHub {
  private readonly subscribers = new Set<BoardSubscriber>();
  private cursor: string | null = null;
  private loop: Promise<void> | null = null;
  private initializing: Promise<void> | null = null;
  private stopped = false;
  private warned = false;

  private readonly reader: BoardStreamReader;
  private readonly logger: Logger;
  private readonly settings: { blockMs: number; readCount: number; retryMs: number };

  constructor(
    reader: BoardStreamReader,
    logger: Logger,
    settings: { blockMs: number; readCount: number; retryMs: number } = BOARD_SSE_SETTINGS,
  ) {
    this.reader = reader;
    this.logger = logger;
    this.settings = settings;
  }

  get size(): number {
    return this.subscribers.size;
  }

  /**
   * Adds the subscriber; resolves with the cursor H (deliveries after this hold only ids > H)
   * and a detach function. Rejects when the stream end can't be read (Redis down).
   */
  async attach(subscriber: BoardSubscriber): Promise<{ cursor: string; detach: () => void }> {
    if (this.stopped) throw new Error("board events hub stopped");
    if (this.cursor === null) {
      this.initializing ??= this.initCursor().finally(() => {
        this.initializing = null;
      });
      await this.initializing;
    }
    // Synchronous from here: no delivery can run between reading the cursor and adding.
    const cursor = this.cursor;
    if (cursor === null) throw new Error("board events hub has no cursor");
    this.subscribers.add(subscriber);
    this.loop ??= this.run().finally(() => {
      this.loop = null;
    });
    return { cursor, detach: () => this.subscribers.delete(subscriber) };
  }

  /** The reader's Redis connection came back: anything may have been lost in between. */
  onReaderReconnected(): void {
    this.cursor = null;
    const subscribers = [...this.subscribers];
    this.subscribers.clear();
    for (const subscriber of subscribers) subscriber.reset("redis_reconnect");
  }

  /** Ends the loop (after the current blocking read returns or fails). */
  async stop(): Promise<void> {
    this.stopped = true;
    this.subscribers.clear();
    await this.loop;
  }

  private async initCursor(): Promise<void> {
    this.cursor = (await this.reader.lastId()) ?? EMPTY_STREAM_ID;
  }

  private async run(): Promise<void> {
    while (!this.stopped && this.subscribers.size > 0) {
      try {
        if (this.cursor === null) await this.initCursor();
        const cursor = this.cursor;
        if (cursor === null) continue;
        const entries = await this.reader.readAfter(cursor, this.settings.blockMs, this.settings.readCount);
        // A reconnect reset the cursor while this read was in flight: drop its result.
        if (this.cursor !== cursor || entries.length === 0) continue;
        this.cursor = entries[entries.length - 1]!.id;
        for (const subscriber of [...this.subscribers]) subscriber.deliver(entries);
        this.warned = false;
      } catch (error: unknown) {
        if (this.stopped) return;
        // One line per outage, not per retry.
        if (!this.warned) {
          this.warned = true;
          this.logger.warn({ err: error }, "Board events read failed; retrying");
        }
        await sleep(this.settings.retryMs);
      }
    }
  }
}

/** Head trim state of the stream, from XINFO STREAM (Redis ≥ 7). */
export interface StreamTrimInfo {
  /** `recorded-first-entry-id`: the oldest entry still in the stream ("0-0" when empty). */
  firstId: string;
  /** `entries-added` − `length`: entries removed so far (we never XDEL: only the MAXLEN trim). */
  removed: number;
}

/** No stream (never written, or lost): nothing was ever trimmed. */
export const UNTRIMMED: StreamTrimInfo = Object.freeze({ firstId: EMPTY_STREAM_ID, removed: 0 });

/** Shared-client reads for one connection's catch-up. */
export interface BoardCatchUpReader {
  trimInfo(): Promise<StreamTrimInfo>;
  /** Entries with afterId < id <= toId, at most count. */
  range(afterId: string, toId: string, count: number): Promise<StreamEntry[]>;
}

/**
 * The head trim state from a raw `XINFO STREAM` reply. node-redis 6 hands `sendCommand`
 * replies back mapped: a plain object (seen with Redis 8.10, int test 2026-12-14), a `Map`
 * (RESP3 type mapping) or the flat RESP2 field/value array — all three are accepted. Throws
 * when a field is missing (Redis < 7) or malformed.
 */
export function parseStreamTrimInfo(reply: unknown): StreamTrimInfo {
  let field: (name: string) => unknown;
  if (Array.isArray(reply)) {
    field = (name) => {
      // Field names sit at even positions; a value equal to a name must not match.
      for (let i = 0; i + 1 < reply.length; i += 2) if (reply[i] === name) return reply[i + 1];
      return undefined;
    };
  } else if (reply instanceof Map) {
    field = (name) => reply.get(name);
  } else if (typeof reply === "object" && reply !== null) {
    field = (name) => (reply as Record<string, unknown>)[name];
  } else {
    throw new Error("XINFO STREAM: unexpected reply");
  }

  const firstId = field("recorded-first-entry-id");
  const added = Number(field("entries-added"));
  const length = Number(field("length"));
  if (typeof firstId !== "string" || !isStreamId(firstId) || !Number.isInteger(added) || !Number.isInteger(length)) {
    throw new Error("XINFO STREAM: no recorded-first-entry-id / entries-added / length (Redis < 7?)");
  }
  return { firstId, removed: Math.max(0, added - length) };
}

export type CatchUpResult = { entries: StreamEntry[] } | { reset: BoardResetReason };

/**
 * Replays (lastEventId, cursor] or says why the client must reload instead.
 *
 * Gap detection (fixed 2026-12-14): the MAXLEN trim removes a PREFIX of the stream, and Redis
 * does not record trimmed ids in `max-deleted-entry-id` (only XDEL does — int test: after
 * XTRIM it stayed 0-0, so a client silently missed the trimmed events). A client at L can have
 * lost entries only if L itself is gone: L < `recorded-first-entry-id` and something was
 * removed. Exact for L = 0-0 (`ready` on an empty stream: every removed entry came after it).
 * For a real entry id it is conservative: if L was exactly the last trimmed entry nothing
 * after it is missing, but the client still reloads — a spare reload, never a silent gap.
 * LAB: relies on the stream never seeing XDEL (only XADD … MAXLEN ~).
 */
export async function catchUp(
  reader: BoardCatchUpReader,
  lastEventId: string,
  cursor: string,
  maxCatchUp: number,
): Promise<CatchUpResult> {
  const order = compareStreamIds(lastEventId, cursor);
  if (order === 0) return { entries: [] };
  if (order > 0) return { reset: "ahead" };

  const trim = await reader.trimInfo();
  if (trim.removed > 0 && compareStreamIds(lastEventId, trim.firstId) < 0) return { reset: "trimmed" };

  const entries = await reader.range(lastEventId, cursor, maxCatchUp + 1);
  if (entries.length > maxCatchUp) return { reset: "too_far" };
  return { entries };
}
