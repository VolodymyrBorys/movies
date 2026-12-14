import type { Request, Response } from "express";
import { createClient } from "redis";
import { REDIS, REDIS_OPTIONS } from "../../infrastructure/redis.ts";
import { logger as rootLogger } from "../../infrastructure/logger.ts";
import {
  boardSseConnections,
  boardSseEventsSentTotal,
  boardSseResetsTotal,
  boardSseSessionsTotal,
  type BoardSseSessionOutcome,
} from "../../infrastructure/metrics.ts";
import { shutdownSignal } from "../../infrastructure/shutdown-signal.ts";
import { AppError } from "../../utils/errors.ts";
import { ConcurrencyGate } from "../agent/concurrency-gate.ts";
import { BOARD_EVENTS_STREAM, parseBoardEvent } from "./board-events.ts";
import {
  BOARD_SSE_SETTINGS,
  BoardEventsHub,
  catchUp,
  EMPTY_STREAM_ID,
  isStreamId,
  type BoardCatchUpReader,
  type BoardResetReason,
  type BoardStreamReader,
  type StreamEntry,
} from "./board-events-hub.ts";

// GET /v1/board-events (B2, 2026-12-14) — live board changes as Server-Sent Events, viewer+.
//
// | event     | id        | data                                         | meaning                    |
// | --------- | --------- | -------------------------------------------- | -------------------------- |
// | `ready`   | stream id | `{}`                                         | live from here; keep the id |
// | `upsert`  | stream id | `{ id, title, status, rank, version }`        | the movie as it is now     |
// | `removed` | stream id | `{ id }`                                     | the movie was deleted      |
// | `reset`   | —         | `{ reason }`                                 | reload the board; closes   |
//
// Client protocol: open the stream first, load the columns after `ready`, then apply every
// event whose `version` is newer than the card's (events can repeat and arrive out of order —
// they are snapshots, B1). Reconnect with the last seen id as `Last-Event-ID`; the server closes
// each connection after ≈lifetimeMs on purpose. Comment lines (`: ping`) are heartbeats.
// `rank` is numeric text: compare it as a decimal, never through a JS number.

const logger = rootLogger.child({ component: "board-events" });
const BUSY_RETRY_AFTER_SECONDS = 5;

function toEntries(messages: readonly { id: string; message: Record<string, string> }[]): StreamEntry[] {
  const entries: StreamEntry[] = [];
  for (const { id, message } of messages) {
    const event = parseBoardEvent(message);
    if (event !== null) entries.push({ id, event });
  }
  return entries;
}

// --- Redis adapters -------------------------------------------------------------------------

// Own connection: XREAD BLOCK holds it for up to blockMs, which would stall every command of
// the shared client and trip its 100 ms timeout. Its reply timeout sits above the block time.
// Created on the first stream, not at startup: a process nobody watches opens no connection.
let readerClient: ReturnType<typeof createClient> | null = null;
let readerConnecting: Promise<unknown> | null = null;
let readerReadyOnce = false;

/** The connected reader. With disableOfflineQueue a command before `ready` fails at once. */
async function getReaderClient(): Promise<ReturnType<typeof createClient>> {
  if (readerClient === null) {
    const client = createClient({
      ...REDIS_OPTIONS,
      commandOptions: { timeout: BOARD_SSE_SETTINGS.blockMs + 2_000, rejectInFlight: true },
    });
    client.on("error", (err: unknown) => {
      // Emitted on every failed reconnect attempt as well (≤ one per 3 s backoff).
      logger.warn({ err }, "Board events Redis reader error");
    });
    client.on("ready", () => {
      if (readerReadyOnce) hub.onReaderReconnected();
      readerReadyOnce = true;
    });
    readerClient = client;
    // The first connect only; later outages are the client's own reconnect loop.
    readerConnecting = client.connect().catch((err: unknown) => {
      logger.warn({ err }, "Board events Redis reader could not connect");
    });
  }
  await readerConnecting;
  if (!readerClient.isReady) throw new Error("board events Redis reader is not connected");
  return readerClient;
}

const streamReader: BoardStreamReader = {
  async lastId() {
    const [newest] = (await (await getReaderClient()).xRevRange(BOARD_EVENTS_STREAM, "+", "-", { COUNT: 1 })) ?? [];
    return newest?.id ?? null;
  },
  async readAfter(afterId, blockMs, count) {
    const reply = await (await getReaderClient()).xRead(
      { key: BOARD_EVENTS_STREAM, id: afterId },
      { BLOCK: blockMs, COUNT: count },
    );
    if (!Array.isArray(reply) || reply.length === 0) return [];
    const stream = reply[0] as { messages: { id: string; message: Record<string, string> }[] };
    return toEntries(stream.messages);
  },
};

const catchUpReader: BoardCatchUpReader = {
  async maxDeletedId() {
    let reply: unknown;
    try {
      // Raw command: the flat RESP2 reply is a field/value list; only one field is needed.
      reply = await REDIS.client.sendCommand(["XINFO", "STREAM", BOARD_EVENTS_STREAM]);
    } catch (error: unknown) {
      // No stream yet: nothing was ever trimmed.
      if (error instanceof Error && /no such key/i.test(error.message)) return EMPTY_STREAM_ID;
      throw error;
    }
    if (!Array.isArray(reply)) throw new Error("XINFO STREAM: unexpected reply");
    const index = reply.indexOf("max-deleted-entry-id");
    const value: unknown = index >= 0 ? reply[index + 1] : undefined;
    if (typeof value !== "string" || !isStreamId(value)) {
      throw new Error("XINFO STREAM: no max-deleted-entry-id (Redis < 7?)");
    }
    return value;
  },
  async range(afterId, toId, count) {
    // `(id` = exclusive start (Redis ≥ 6.2).
    const reply = await REDIS.client.xRange(BOARD_EVENTS_STREAM, `(${afterId}`, toId, { COUNT: count });
    return toEntries(reply ?? []);
  },
};

const hub = new BoardEventsHub(streamReader, logger);
// LAB: simplified — per-process cap (like the review stream gate): replicas × maxConnections.
const gate = new ConcurrencyGate(BOARD_SSE_SETTINGS.maxConnections);

/** Graceful shutdown (server.ts), after the HTTP server closed. */
export async function stopBoardEvents(): Promise<void> {
  const client = readerClient;
  readerClient = null;
  readerConnecting = null;
  // Closing the connection fails the in-flight XREAD, which ends the hub loop.
  const stopped = hub.stop();
  if (client?.isOpen) await client.quit().catch(() => client.destroy());
  await stopped;
}

// --- SSE ------------------------------------------------------------------------------------

function frame(event: string, data: unknown, id?: string): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function entryFrame({ id, event }: StreamEntry): string {
  const { type, ...data } = event;
  return frame(type, data, id);
}

/**
 * GET /v1/board-events. Errors before the stream starts are JSON: 401/403 (protect), 400
 * (malformed Last-Event-ID), 503 BOARD_STREAM_BUSY / BOARD_STREAM_UNAVAILABLE + Retry-After.
 *
 * LAB: simplified — http_requests_total/duration count the whole stream as one 200 request
 * (up to lifetimeMs long); the session outcome is in board_sse_sessions_total.
 */
export const streamBoardEvents = async (req: Request, res: Response) => {
  const lastEventIdHeader = req.get("Last-Event-ID");
  const lastEventId = lastEventIdHeader === undefined || lastEventIdHeader === "" ? null : lastEventIdHeader;
  if (lastEventId !== null && !isStreamId(lastEventId)) {
    throw new AppError("Last-Event-ID must be a stream id (<ms>-<seq>)", {
      code: "VALIDATION_ERROR",
      statusCode: 400,
      expose: true,
    });
  }

  const release = gate.tryAcquire();
  if (!release) {
    boardSseSessionsTotal.inc({ outcome: "busy" });
    res.setHeader("Retry-After", String(BUSY_RETRY_AFTER_SECONDS));
    throw new AppError("Too many live board streams, retry later", {
      code: "BOARD_STREAM_BUSY",
      statusCode: 503,
      retryable: true,
      expose: true,
    });
  }

  let detach: (() => void) | null = null;
  try {
    // Live entries that arrive while the catch-up is read are queued, then sent in order.
    let catchingUp = true;
    const queued: StreamEntry[] = [];
    let finish: (outcome: BoardSseSessionOutcome) => void = () => {};
    const ended = new Promise<BoardSseSessionOutcome>((resolve) => {
      finish = resolve;
    });

    const write = (chunk: string): void => {
      if (res.destroyed || res.writableEnded) return;
      res.write(chunk);
      if (res.writableLength > BOARD_SSE_SETTINGS.maxBufferedBytes) finish("slow");
    };
    const sendEntries = (entries: readonly StreamEntry[]): void => {
      for (const entry of entries) write(entryFrame(entry));
      boardSseEventsSentTotal.inc(entries.length);
    };
    const reset = (reason: BoardResetReason): void => {
      boardSseResetsTotal.inc({ reason });
      write(frame("reset", { reason }));
      finish("reset");
    };

    let attached: { cursor: string; detach: () => void };
    try {
      attached = await hub.attach({
        deliver: (entries) => (catchingUp ? queued.push(...entries) : sendEntries(entries)),
        reset,
      });
    } catch (error: unknown) {
      boardSseSessionsTotal.inc({ outcome: "unavailable" });
      logger.warn({ err: error }, "Board events stream unavailable");
      res.setHeader("Retry-After", String(BUSY_RETRY_AFTER_SECONDS));
      throw new AppError("Live board is unavailable, retry later", {
        code: "BOARD_STREAM_UNAVAILABLE",
        statusCode: 503,
        retryable: true,
        expose: true,
      });
    }
    detach = attached.detach;

    const replay =
      lastEventId === null
        ? { entries: [] }
        : await catchUp(catchUpReader, lastEventId, attached.cursor, BOARD_SSE_SETTINGS.maxCatchUp).catch(
            (error: unknown) => {
              // The stream is live; a failed catch-up can't be told apart from a gap → reload.
              logger.warn({ err: error }, "Board events catch-up failed");
              return { reset: "trimmed" as const };
            },
          );

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      // Proxies that buffer by default (nginx) must pass chunks through.
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    boardSseConnections.inc();

    const heartbeat = setInterval(() => write(": ping\n\n"), BOARD_SSE_SETTINGS.heartbeatMs);
    // ±10 % so connections opened together (a rollout, a reset) don't all reconnect together.
    const lifetimeMs = BOARD_SSE_SETTINGS.lifetimeMs * (0.9 + Math.random() * 0.2);
    const lifetime = setTimeout(() => finish("lifetime"), lifetimeMs);
    const onClose = () => finish("client_closed");
    const onShutdown = () => finish("shutdown");
    res.on("close", onClose);
    shutdownSignal.addEventListener("abort", onShutdown, { once: true });
    if (shutdownSignal.aborted) finish("shutdown");

    try {
      write(`retry: ${BOARD_SSE_SETTINGS.clientRetryMs}\n\n`);
      if ("reset" in replay) {
        reset(replay.reset);
      } else {
        // Order by id: replay (≤ cursor), `ready` carrying the cursor (a reconnect resumes after
        // it even if no event arrives meanwhile), then the queued live entries (> cursor).
        sendEntries(replay.entries);
        write(frame("ready", {}, attached.cursor));
        sendEntries(queued);
        catchingUp = false;
      }
      boardSseSessionsTotal.inc({ outcome: await ended });
    } finally {
      clearInterval(heartbeat);
      clearTimeout(lifetime);
      res.off("close", onClose);
      shutdownSignal.removeEventListener("abort", onShutdown);
      boardSseConnections.dec();
      if (!res.writableEnded) res.end();
    }
  } finally {
    detach?.();
    release();
  }
};
