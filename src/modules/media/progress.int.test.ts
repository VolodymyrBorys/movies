import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../app.ts";
import { PG } from "../../infrastructure/postgres.ts";
import { signedIn } from "../../test/http-auth.ts";
import { createTestSession } from "../../test/integration-auth.ts";
import {
  insertMovie,
  resetState,
  startInfrastructure,
  stopInfrastructure,
} from "../../test/integration-db.ts";
import { usersRepository } from "../auth/users.repository.ts";
import { UPSERT_PROGRESS_SQL, progressRepository } from "./progress.repository.ts";

// V1.6 against real PostgreSQL (migrated schema): what the mocked route test cannot prove —
// the upsert's ordering rule, the DB CHECKs, both FK cascades, the microsecond date format,
// that heartbeat updates are HOT, and the whole HTTP path with a real session.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const TEST_PASSWORD_HASH =
  "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async function createUser(): Promise<string> {
  const user = await usersRepository.createUser({
    email: `progress-${Math.random().toString(36).slice(2)}@test.io`,
    passwordHash: TEST_PASSWORD_HASH,
    role: "viewer",
  });
  return user.id;
}

const S1 = "0f8fad5b-d9cb-469f-a165-70867728950e";
const S2 = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const beat = (positionSeconds: number, seq: number, sessionId = S1) => ({
  positionSeconds,
  durationSeconds: 600,
  sessionId,
  seq,
});

async function rowCount(table: string, where: string, params: unknown[]): Promise<number> {
  const { rows } = await PG.writeQuery<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params);
  return Number(rows[0]?.n ?? 0);
}

describe("progressRepository (real PostgreSQL)", () => {
  let userId: string;
  let movieId: string;

  beforeEach(async () => {
    userId = await createUser();
    movieId = await insertMovie({ createdAt: "2026-12-14T10:00:00.000001Z" });
  });

  it("inserts, then reads back with an RFC 3339 microsecond timestamp", async () => {
    expect(await progressRepository.upsert(userId, movieId, beat(272.4, 0))).toBe("written");

    const stored = await progressRepository.get(userId, movieId);
    expect(stored).toMatchObject({ positionSeconds: 272.4, durationSeconds: 600 });
    expect(stored?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });

  it("same session: a late (lower seq) or repeated heartbeat is stale; seeking back with a higher seq writes", async () => {
    await progressRepository.upsert(userId, movieId, beat(100, 5));

    expect(await progressRepository.upsert(userId, movieId, beat(90, 4))).toBe("stale");
    expect(await progressRepository.upsert(userId, movieId, beat(100, 5))).toBe("stale"); // retry
    expect((await progressRepository.get(userId, movieId))?.positionSeconds).toBe(100);

    expect(await progressRepository.upsert(userId, movieId, beat(30, 6))).toBe("written"); // seek back
    expect((await progressRepository.get(userId, movieId))?.positionSeconds).toBe(30);
  });

  it("a new session takes over even with a lower seq (reload / another device)", async () => {
    await progressRepository.upsert(userId, movieId, beat(400, 40, S1));

    expect(await progressRepository.upsert(userId, movieId, beat(10, 0, S2))).toBe("written");
    expect((await progressRepository.get(userId, movieId))?.positionSeconds).toBe(10);
    // The old session's next heartbeat takes over back (documented LAB limitation).
    expect(await progressRepository.upsert(userId, movieId, beat(410, 41, S1))).toBe("written");
  });

  it("keeps users apart", async () => {
    const other = await createUser();
    await progressRepository.upsert(userId, movieId, beat(100, 0));
    await progressRepository.upsert(other, movieId, beat(7, 0));

    expect((await progressRepository.get(userId, movieId))?.positionSeconds).toBe(100);
    expect((await progressRepository.get(other, movieId))?.positionSeconds).toBe(7);
  });

  it("not_found for an unknown movie (movie FK), nothing written", async () => {
    const missing = "22222222-2222-4222-8222-222222222222";
    expect(await progressRepository.upsert(userId, missing, beat(1, 0))).toBe("not_found");
    expect(await rowCount("playback_progress", "movie_id = $1", [missing])).toBe(0);
  });

  it("the DB rejects what validation also rejects (CHECK constraints)", async () => {
    await expect(
      progressRepository.upsert(userId, movieId, { ...beat(0, 0), positionSeconds: 700 }),
    ).rejects.toMatchObject({ code: "23514", constraint: "playback_progress_position_range" });
    await expect(
      progressRepository.upsert(userId, movieId, { ...beat(0, 0), durationSeconds: 0 }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      progressRepository.upsert(userId, movieId, { ...beat(0, 0), seq: -1 }),
    ).rejects.toMatchObject({ code: "23514", constraint: "playback_progress_seq_nonneg" });
  });

  it("delete removes the row; deleting again is fine", async () => {
    await progressRepository.upsert(userId, movieId, beat(100, 0));
    await progressRepository.delete(userId, movieId);
    await progressRepository.delete(userId, movieId);
    expect(await progressRepository.get(userId, movieId)).toBeNull();
  });

  it("cascades on movie delete and on user delete", async () => {
    const other = await insertMovie({ createdAt: "2026-12-14T10:00:00.000002Z" });
    await progressRepository.upsert(userId, movieId, beat(1, 0));
    await progressRepository.upsert(userId, other, beat(2, 0));

    await PG.writeQuery("DELETE FROM movies WHERE id = $1", [movieId]);
    expect(await rowCount("playback_progress", "movie_id = $1", [movieId])).toBe(0);
    expect(await rowCount("playback_progress", "movie_id = $1", [other])).toBe(1);

    await PG.writeQuery("DELETE FROM app_users WHERE id = $1", [userId]);
    expect(await rowCount("playback_progress", "user_id = $1", [userId])).toBe(0);
  });

  it("heartbeat updates are HOT (no indexed column changes): 20 updates, 20 HOT", async () => {
    await progressRepository.upsert(userId, movieId, beat(0, 0));

    // pg_stat_xact_user_tables counts this transaction only: no waiting for the stats flush.
    // 20 row versions (~100 B each) fit in the page of a freshly truncated table, so every
    // update can stay on the page. LAB: a long-running table also depends on page pruning.
    const stats = await PG.transaction(async (client) => {
      for (let seq = 1; seq <= 20; seq++) {
        await client.query(UPSERT_PROGRESS_SQL, [userId, movieId, seq * 15, 600, S1, seq]);
      }
      const { rows } = await client.query<{ upd: string; hot: string }>(
        `SELECT n_tup_upd AS upd, n_tup_hot_upd AS hot
         FROM pg_stat_xact_user_tables WHERE relname = 'playback_progress'`,
      );
      return rows[0];
    });

    expect(Number(stats?.upd)).toBe(20);
    expect(Number(stats?.hot)).toBe(20);
  });
});

describe("HTTP with a real session", () => {
  it("PUT → GET → DELETE round trip, CSRF and ownership by session", async () => {
    const movieId = await insertMovie({ createdAt: "2026-12-14T10:00:00.000001Z" });
    const api = signedIn(app, await createTestSession("viewer"));
    const path = `/v1/movies/${movieId}/progress`;

    expect((await api.get(path)).body).toEqual({ data: null });
    expect((await api.put(path).send(beat(272.4, 1))).status).toBe(204);
    expect((await api.put(path).send(beat(200, 0))).status).toBe(204); // stale: kept 272.4

    const got = await api.get(path);
    expect(got.status).toBe(200);
    expect(got.body.data).toMatchObject({ positionSeconds: 272.4, durationSeconds: 600 });

    // Another user sees nothing of it.
    const other = signedIn(app, await createTestSession("viewer"));
    expect((await other.get(path)).body).toEqual({ data: null });

    expect((await api.delete(path)).status).toBe(204);
    expect((await api.get(path)).body).toEqual({ data: null });

    const missing = `/v1/movies/33333333-3333-4333-8333-333333333333/progress`;
    expect((await api.put(missing).send(beat(1, 0))).status).toBe(404);
  });
});
