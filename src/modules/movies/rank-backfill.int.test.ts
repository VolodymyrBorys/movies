import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../../infrastructure/postgres.ts";
import {
  insertMovie,
  resetState,
  startInfrastructure,
  stopInfrastructure,
} from "../../test/integration-db.ts";
import { backfillMovieRanks, type RankBackfillOptions } from "./rank-backfill.ts";

// Integration: the rank backfill against real PostgreSQL (migrated schema, rank column).
// Small batches so every test crosses several keyset batch boundaries.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const RUN: RankBackfillOptions = { batchSize: 2, pauseMs: 0, dryRun: false };

/** 7 movies, one second apart (index 0 = oldest), statuses mixed. */
async function seed(): Promise<string[]> {
  const statuses = ["draft", "published", "draft", "archived", "draft", "published", "draft"];
  const ids: string[] = [];
  for (const [i, status] of statuses.entries()) {
    ids.push(
      await insertMovie({ createdAt: `2026-01-01T00:00:0${i}.000000Z`, status }),
    );
  }
  return ids;
}

async function ranks(): Promise<Map<string, string | null>> {
  const { rows } = await PG.writeQuery<{ id: string; rank: string | null }>(
    "SELECT id, rank::text AS rank FROM movies",
  );
  return new Map(rows.map((row) => [row.id, row.rank]));
}

describe("backfillMovieRanks (real PostgreSQL)", () => {
  it("numbers each status column 1..N newest first, across batch boundaries", async () => {
    const ids = await seed();

    const result = await backfillMovieRanks(RUN);

    const r = await ranks();
    // draft: indexes 6, 4, 2, 0 (newest first); published: 5, 1; archived: 3.
    expect([6, 4, 2, 0].map((i) => r.get(ids[i]!))).toEqual(["1", "2", "3", "4"]);
    expect([5, 1].map((i) => r.get(ids[i]!))).toEqual(["1", "2"]);
    expect(r.get(ids[3]!)).toBe("1");
    expect(result).toMatchObject({ scanned: 7, updated: 7, skipped: 0, batches: 4 });
    expect(result.remainingNull).toEqual({});
    expect(result.startOffsets).toEqual({});
  });

  it("leaves ranks written by dual write alone and does not count them", async () => {
    const ids = await seed();
    await PG.writeQuery("UPDATE movies SET rank = -5 WHERE id = $1", [ids[6]]);

    await backfillMovieRanks(RUN);

    const r = await ranks();
    expect(r.get(ids[6]!)).toBe("-5");
    // The remaining drafts still start at 1.
    expect([4, 2, 0].map((i) => r.get(ids[i]!))).toEqual(["1", "2", "3"]);
  });

  it("a resumed run after a crash gives the same ranks as one full run", async () => {
    await seed();
    await backfillMovieRanks(RUN);
    const full = await ranks();

    // A crash after the walk passed the 3 newest rows (draft 1, published 1, draft 2):
    // the 4 older rows are still NULL.
    await PG.writeQuery(
      "UPDATE movies SET rank = NULL WHERE created_at < '2026-01-01T00:00:04Z'",
    );
    const resumed = await backfillMovieRanks(RUN);

    expect(await ranks()).toEqual(full);
    expect(resumed.startOffsets).toEqual({ draft: 2, published: 1 });
    expect(resumed.updated).toBe(4);
  });

  it("does not bump version (owner exception: rank is not in any representation)", async () => {
    await seed();

    await backfillMovieRanks(RUN);

    const { rows } = await PG.writeQuery<{ version: number }>(
      "SELECT DISTINCT version FROM movies",
    );
    expect(rows).toEqual([{ version: 1 }]);
  });

  it("dry run writes nothing and reports rows without a rank per status", async () => {
    await seed();

    const result = await backfillMovieRanks({ ...RUN, dryRun: true });

    expect(result.remainingNull).toEqual({ draft: 4, published: 2, archived: 1 });
    expect(result.updated).toBe(0);
    expect([...(await ranks()).values()].every((rank) => rank === null)).toBe(true);
  });
});
