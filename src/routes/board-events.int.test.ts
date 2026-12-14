import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../app.ts";
import { REDIS } from "../infrastructure/redis.ts";
import { SESSION_COOKIE } from "../modules/auth/session-token.ts";
import {
  appendBoardEvent,
  BOARD_EVENTS_STREAM,
  type BoardEventsRedisClient,
} from "../modules/movies/board-events.ts";
import { stopBoardEvents } from "../modules/movies/board-events.controller.ts";
import { moviesRepository } from "../modules/movies/movies.repository.ts";
import { runCacheInvalidationBatch } from "../workers/cache-invalidation.ts";
import { createTestSession } from "../test/integration-auth.ts";
import { insertMovie, resetState, startInfrastructure, stopInfrastructure } from "../test/integration-db.ts";

// Integration (live board B2): the real SSE endpoint over a real socket, real session, real
// Redis (db 15) and PG. B1's outbox handler is run explicitly, not by its 1 s loop.

let server: Server;
let baseUrl: string;
let cookie: string;

beforeAll(async () => {
  await startInfrastructure();
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await stopBoardEvents();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopInfrastructure();
});
beforeEach(async () => {
  await resetState();
  cookie = `${SESSION_COOKIE}=${await createTestSession("viewer")}`;
});

interface Frame {
  id?: string;
  event?: string;
  data?: unknown;
}

/** An open SSE connection: frames parsed as they arrive. */
async function open(lastEventId?: string) {
  const controller = new AbortController();
  const headers: Record<string, string> = { Cookie: cookie };
  if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
  const res = await fetch(`${baseUrl}/v1/board-events`, { headers, signal: controller.signal });
  const frames: Frame[] = [];
  let ended = false;

  if (res.ok && res.body !== null) {
    void (async () => {
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const frame: Frame = {};
            for (const line of block.split("\n")) {
              if (line.startsWith("id: ")) frame.id = line.slice(4);
              else if (line.startsWith("event: ")) frame.event = line.slice(7);
              else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
            }
            if (frame.event !== undefined) frames.push(frame);
          }
        }
      } catch {
        // aborted by the test
      } finally {
        ended = true;
      }
    })();
  }

  return {
    res,
    frames,
    isEnded: () => ended,
    close: () => controller.abort(),
    async waitFor(predicate: (frames: Frame[]) => boolean, timeoutMs = 4_000): Promise<Frame[]> {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(frames)) {
        if (Date.now() > deadline) throw new Error(`timed out; frames: ${JSON.stringify(frames)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return frames;
    },
  };
}

const redisClient = () => REDIS.client as unknown as BoardEventsRedisClient;
const hasEvent = (name: string) => (frames: Frame[]) => frames.some((f) => f.event === name);

describe("GET /v1/board-events", () => {
  it("sends `ready` with a stream id, then an upsert after a committed movie write", async () => {
    const id = await insertMovie({ createdAt: "2026-01-01T00:00:00.000000Z", status: "draft" });
    const stream = await open();
    try {
      expect(stream.res.status).toBe(200);
      expect(stream.res.headers.get("content-type")).toMatch(/^text\/event-stream/);
      const [ready] = await stream.waitFor(hasEvent("ready"));
      expect(ready?.id).toMatch(/^\d+-\d+$/);

      await moviesRepository.updateMovie(id, "published", null);
      await runCacheInvalidationBatch();

      const frames = await stream.waitFor(hasEvent("upsert"));
      const upsert = frames.find((f) => f.event === "upsert");
      expect(upsert?.data).toMatchObject({ id, status: "published", version: 2 });
      expect(typeof (upsert?.data as { rank: unknown }).rank).toBe("string");
    } finally {
      stream.close();
    }
  });

  it("resumes after Last-Event-ID: replays the missed entries, then `ready`", async () => {
    const first = await open();
    const [ready] = await first.waitFor(hasEvent("ready"));
    first.close();

    await appendBoardEvent(redisClient(), { type: "removed", id: "a" });
    await appendBoardEvent(redisClient(), { type: "removed", id: "b" });

    const resumed = await open(ready!.id);
    try {
      const frames = await resumed.waitFor(hasEvent("ready"));
      expect(frames.map((f) => [f.event, (f.data as { id?: string }).id])).toEqual([
        ["removed", "a"],
        ["removed", "b"],
        ["ready", undefined],
      ]);
      // ids ascend; `ready` carries the newest one.
      expect(frames[2]?.id).toBe(frames[1]?.id);
    } finally {
      resumed.close();
    }
  });

  it("tells a client that missed trimmed entries to reload (reset: trimmed), then closes", async () => {
    const first = await open();
    const [ready] = await first.waitFor(hasEvent("ready"));
    first.close();
    await appendBoardEvent(redisClient(), { type: "removed", id: "a" });
    await appendBoardEvent(redisClient(), { type: "removed", id: "b" });
    // What MAXLEN does to old entries: "a" is gone, so max-deleted-entry-id > ready's id.
    await REDIS.client.xTrim(BOARD_EVENTS_STREAM, "MAXLEN", 1);

    const stream = await open(ready!.id);
    const frames = await stream.waitFor(hasEvent("reset"));

    expect(frames.find((f) => f.event === "reset")?.data).toEqual({ reason: "trimmed" });
    await stream.waitFor(() => stream.isEnded());
  });

  it("tells a client ahead of the stream to reload (reset: ahead)", async () => {
    const stream = await open(`${Date.now() + 3_600_000}-0`);
    const frames = await stream.waitFor(hasEvent("reset"));

    expect(frames.find((f) => f.event === "reset")?.data).toEqual({ reason: "ahead" });
  });

  it("400 for a malformed Last-Event-ID, 401 without a session", async () => {
    const bad = await open("not-an-id");
    expect(bad.res.status).toBe(400);

    const anonymous = await fetch(`${baseUrl}/v1/board-events`);
    expect(anonymous.status).toBe(401);
  });
});
