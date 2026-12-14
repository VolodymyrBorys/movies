import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../app.ts";
import { signedIn } from "../test/http-auth.ts";
import { createTestSession } from "../test/integration-auth.ts";
import { PG } from "../infrastructure/postgres.ts";
import { moviesRepository } from "../modules/movies/movies.repository.ts";
import {
  insertMovie,
  outboxRows,
  resetState,
  startInfrastructure,
  stopInfrastructure,
} from "../test/integration-db.ts";

// Integration: board read (GET /v1/movies?status=&sort=rank) and board move (PATCH with
// `position`) against real PostgreSQL + Redis. Ranks are set directly where a test needs an
// exact starting layout.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

let api: ReturnType<typeof signedIn>;
beforeEach(async () => {
  api = signedIn(app, await createTestSession("admin"));
});

let seconds = 0;
/** A movie in `status` with an exact rank (null = not backfilled yet). */
async function card(status: string, rank: string | null): Promise<string> {
  seconds++;
  const id = await insertMovie({
    createdAt: `2026-01-01T00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.000000Z`,
    status,
  });
  await PG.writeQuery("UPDATE movies SET rank = $2::numeric WHERE id = $1", [id, rank]);
  return id;
}

async function rankOf(id: string): Promise<string | null> {
  const { rows } = await PG.writeQuery<{ rank: string | null }>(
    "SELECT rank::text AS rank FROM movies WHERE id = $1",
    [id],
  );
  return rows[0]!.rank;
}

/** Every id of one column, page by page through the board cursor. */
async function column(status: string, limit: number): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const query: Record<string, string> = { status, sort: "rank", limit: String(limit) };
    if (cursor !== null) query.cursor = cursor;
    const res = await request(app).get("/v1/movies").query(query);
    expect(res.status).toBe(200);
    ids.push(...(res.body.data as { id: string }[]).map((m) => m.id));
    cursor = res.body.nextCursor;
    if (cursor === null) return ids;
  }
  throw new Error("board pagination did not terminate");
}

function move(id: string, status: string, aboveId: string | null, belowId: string | null) {
  return api.patch(`/v1/movies/${id}`).send({ status, position: { aboveId, belowId } });
}

describe("GET /v1/movies?status=&sort=rank (board column)", () => {
  it("returns one status in rank order, every card once across pages; ties by id", async () => {
    const top = await card("draft", "-5");
    const tieA = await card("draft", "2");
    const tieB = await card("draft", "2");
    const bottom = await card("draft", "3.5");
    await card("published", "1");
    await card("draft", null); // not backfilled: not on the board

    const [first, second] = [tieA, tieB].sort();
    expect(await column("draft", 1)).toEqual([top, first, second, bottom]);
    expect(await column("draft", 100)).toEqual([top, first, second, bottom]);
  });

  it("returns the list item shape and rejects sort=rank without a status", async () => {
    await card("archived", "1");

    const res = await request(app).get("/v1/movies").query({ status: "archived", sort: "rank" });
    expect(Object.keys(res.body.data[0]).sort()).toEqual(["id", "status", "title", "version"]);

    const bad = await request(app).get("/v1/movies").query({ sort: "rank" });
    expect(bad.status).toBe(400);
  });
});

describe("PATCH /v1/movies/:id with position (board move)", () => {
  it("puts the card between its neighbours (midpoint), bumps version, writes the outbox", async () => {
    const a = await card("draft", "1");
    const b = await card("draft", "2");
    const moved = await card("draft", "3");

    const res = await move(moved, "draft", a, b);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id: moved, status: "draft", version: 2 });
    expect(res.headers.etag).toBe('"2"');
    expect(await rankOf(moved)).toBe("1.5");
    expect(await column("draft", 10)).toEqual([a, moved, b]);
    expect(await outboxRows()).toHaveLength(1);
  });

  it("moves a card into another column between two cards", async () => {
    const a = await card("published", "10");
    const b = await card("published", "11");
    const moved = await card("draft", "1");

    const res = await move(moved, "published", a, b);

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("published");
    expect(await rankOf(moved)).toBe("10.5");
    expect(await column("draft", 10)).toEqual([]);
  });

  it.each([
    ["bottom (above only)", "above", "6"],
    ["top (below only)", "below", "4"],
  ])("edge: %s", async (_name, side, expected) => {
    const neighbour = await card("draft", "5");
    const moved = await card("archived", "1");

    const res =
      side === "above"
        ? await move(moved, "draft", neighbour, null)
        : await move(moved, "draft", null, neighbour);

    expect(res.status).toBe(200);
    expect(await rankOf(moved)).toBe(expected);
  });

  // The client may have loaded only part of a column: "after the last card I see" must not
  // jump over unloaded cards between it and rank + 1.
  it.each([
    ["above only → directly below it", "above", "1.25"],
    ["below only → directly above it", "below", "1.75"],
  ])("one neighbour, a closer card exists: %s", async (_name, side, expected) => {
    const a = await card("draft", "1");
    const b = await card("draft", "2");
    const unseen = await card("draft", "1.5");
    const moved = await card("archived", "1");

    const res =
      side === "above" ? await move(moved, "draft", a, null) : await move(moved, "draft", null, b);

    expect(res.status).toBe(200);
    expect(await rankOf(moved)).toBe(expected);
    const order = side === "above" ? [a, moved, unseen, b] : [a, unseen, moved, b];
    expect(await column("draft", 10)).toEqual(order);
  });

  it("one neighbour ignores the moved card's own old rank in that column", async () => {
    const a = await card("draft", "1");
    const moved = await card("draft", "1.5");

    await move(moved, "draft", a, null).expect(200);

    expect(await rankOf(moved)).toBe("2");
  });

  it("an empty column (both edges null) puts the card on top", async () => {
    const moved = await card("draft", "1");

    await move(moved, "archived", null, null).expect(200);

    expect(Number(await rankOf(moved))).toBeLessThan(0);
  });

  // The reason for numeric: a float8 midpoint would collide with a neighbour after ~52 drops
  // into the same gap. Repository-level so the loop stays fast.
  it("80 drops into the same gap stay strictly ordered (exact numeric midpoints)", async () => {
    const a = await card("draft", "1");
    const b = await card("draft", "2");
    const placed: string[] = [];
    let below = b;
    for (let i = 0; i < 80; i++) {
      const id = await card("archived", "1");
      const result = await moviesRepository.updateMovie(id, "draft", null, undefined, {
        aboveId: a,
        belowId: below,
      });
      expect(result.kind).toBe("updated");
      placed.unshift(id);
      below = id;
    }

    expect(await column("draft", 100)).toEqual([a, ...placed, b]);
    const { rows } = await PG.writeQuery<{ distinct_ranks: number; max_scale: number }>(
      "SELECT count(DISTINCT rank)::int AS distinct_ranks, max(scale(rank)) AS max_scale FROM movies WHERE status = 'draft'",
    );
    expect(rows[0]).toEqual({ distinct_ranks: 82, max_scale: 80 });
  });

  it("two concurrent drops into one gap both succeed; equal ranks, ordered by id", async () => {
    const a = await card("draft", "1");
    const b = await card("draft", "2");
    const x = await card("archived", "1");
    const y = await card("archived", "2");

    const results = await Promise.all([move(x, "draft", a, b), move(y, "draft", a, b)]);

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect([await rankOf(x), await rankOf(y)]).toEqual(["1.5", "1.5"]);
    expect(await column("draft", 1)).toEqual([a, ...[x, y].sort(), b]);
  });

  it.each([
    ["a missing neighbour", async () => ["0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9", null] as const],
    ["a neighbour in another column", async () => [await card("published", "1"), null] as const],
    ["a neighbour without a rank", async () => [await card("draft", null), null] as const],
    [
      "inverted neighbours",
      async () => [await card("draft", "2"), await card("draft", "1")] as const,
    ],
  ])("409 POSITION_CONFLICT for %s; nothing written", async (_name, neighbours) => {
    const moved = await card("draft", "7");
    const [aboveId, belowId] = await neighbours();

    const res = await move(moved, "draft", aboveId, belowId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("POSITION_CONFLICT");
    expect(await rankOf(moved)).toBe("7");
    expect(await outboxRows()).toHaveLength(0);
  });

  it("400 when the card names itself as a neighbour", async () => {
    const moved = await card("draft", "1");

    const res = await move(moved, "draft", moved, null);

    expect(res.status).toBe(400);
  });

  it("If-Match still applies: a stale ETag is 412, nothing moves", async () => {
    const a = await card("draft", "1");
    const moved = await card("draft", "5");

    const res = await api
      .patch(`/v1/movies/${moved}`)
      .set("If-Match", '"7"')
      .send({ status: "draft", position: { aboveId: null, belowId: a } });

    expect(res.status).toBe(412);
    expect(await rankOf(moved)).toBe("5");
  });

  it("a cached column page shows the move right after it (shared list version)", async () => {
    const a = await card("draft", "1");
    const b = await card("draft", "2");
    expect(await column("draft", 10)).toEqual([a, b]); // fills the cache

    await move(b, "draft", null, a).expect(200);

    expect(await column("draft", 10)).toEqual([b, a]);
  });

  it("an Idempotency-Key replay of a move writes once", async () => {
    const a = await card("draft", "1");
    const b = await card("draft", "2");
    const moved = await card("draft", "3");
    const send = () =>
      api
        .patch(`/v1/movies/${moved}`)
        .set("Idempotency-Key", "board-move-1")
        .send({ status: "draft", position: { aboveId: a, belowId: b } });

    const first = await send();
    const replay = await send();

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body).toEqual(first.body);
    expect(await outboxRows()).toHaveLength(1);
  });
});
