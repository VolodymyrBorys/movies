import { PG } from "../../infrastructure/postgres.ts";

// Live board (B1, 2026-12-14; plan: docs/progress/ui.md → "Live board"). Every committed movie
// write leaves a cache_invalidation_outbox row (same transaction); its handler appends a SNAPSHOT
// of the movie's current state to one Redis Stream, which the API tails as SSE (B2).
//
// Snapshot, not a delta: delivery is at-least-once (outbox retries, SSE resume) and a later
// write may be read before an earlier event is handled — the client keeps a card only if the
// event's `version` is newer than what it shows, so duplicates and reordering are harmless.
// The state is read when the event is handled, not when it was written: two writes in one
// poll interval give two events with the same (latest) snapshot.
//
// Entry fields (all strings):
//   type=upsert  id title status rank version   the movie as it is now (rank: numeric text)
//   type=removed id                              the movie no longer exists
//
// Bounded because Redis runs with `noeviction` (P4.4): every append trims to ≈MAXLEN. No TTL —
// one shared stream; a client behind the oldest entry gets a `reset` (B2), not a replay.
// PostgreSQL stays the source of truth: the stream only tells clients what to re-render.

export const BOARD_EVENTS_STREAM = "movies:board:events";

export const BOARD_EVENTS_SETTINGS = Object.freeze({
  /** Approximate trim (`MAXLEN ~`). ≈200 B per entry → ≈2 MB of Redis memory. */
  maxLen: 10_000,
});

export interface BoardSnapshot {
  id: string;
  title: string;
  status: string;
  /** numeric as PostgreSQL text: a JS number would round long fractional ranks. */
  rank: string;
  version: number;
}

export type BoardEvent =
  | ({ type: "upsert" } & BoardSnapshot)
  | { type: "removed"; id: string };

export function boardEventFields(event: BoardEvent): Record<string, string> {
  if (event.type === "removed") return { type: "removed", id: event.id };
  return {
    type: "upsert",
    id: event.id,
    title: event.title,
    status: event.status,
    rank: event.rank,
    version: String(event.version),
  };
}

/** Entry fields as written; null for anything this version did not write. */
export function parseBoardEvent(fields: Readonly<Record<string, string>>): BoardEvent | null {
  const id = fields["id"];
  if (typeof id !== "string" || id === "") return null;

  switch (fields["type"]) {
    case "removed":
      return { type: "removed", id };
    case "upsert": {
      const { title, status, rank } = fields;
      const version = Number(fields["version"]);
      if (
        typeof title !== "string" ||
        typeof status !== "string" ||
        typeof rank !== "string" ||
        !Number.isInteger(version) ||
        version < 1
      ) {
        return null;
      }
      return { type: "upsert", id, title, status, rank, version };
    }
    default:
      return null;
  }
}

// Loose hex 8-4-4-4-12 (like z.guid()): seeded ids are md5(...)::uuid, not RFC 9562.
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** outbox aggregate_id is text: only a uuid can name a movie (anything else gets no event). */
export function isMovieId(value: string): boolean {
  return UUID_TEXT.test(value);
}

/**
 * Current state of the given movies, keyed by LOWER-CASE id (missing = deleted). PostgreSQL
 * returns uuids in lower case, while an outbox aggregate_id comes from the request path and
 * may be upper case — look up with `.toLowerCase()`, or a live movie would read as removed.
 * One query per outbox batch, on the primary: the event must describe the committed write,
 * never a lagging replica.
 */
export async function loadBoardSnapshots(ids: readonly string[]): Promise<Map<string, BoardSnapshot>> {
  const snapshots = new Map<string, BoardSnapshot>();
  if (ids.length === 0) return snapshots;
  // A non-uuid id would fail `::uuid[]` for the whole batch.
  if (!ids.every(isMovieId)) throw new Error("loadBoardSnapshots: expected only movie ids (uuid)");

  const { rows } = await PG.writeQuery<BoardSnapshot>(
    `
      SELECT id, title, status, rank::text AS rank, version
      FROM movies
      WHERE id = ANY($1::uuid[])
    `,
    [ids],
  );
  for (const row of rows) snapshots.set(row.id, row);
  return snapshots;
}

/** Minimal surface of a node-redis client used to append. */
export interface BoardEventsRedisClient {
  xAdd(
    key: string,
    id: string,
    fields: Record<string, string>,
    options: { TRIM: { strategy: "MAXLEN"; strategyModifier: "~"; threshold: number } },
  ): Promise<unknown>;
}

/** XADD with an approximate trim. Throws on failure: the caller retries through the outbox. */
export async function appendBoardEvent(client: BoardEventsRedisClient, event: BoardEvent): Promise<void> {
  await client.xAdd(BOARD_EVENTS_STREAM, "*", boardEventFields(event), {
    TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: BOARD_EVENTS_SETTINGS.maxLen },
  });
}
