import { PG } from "../../infrastructure/postgres.ts";
import { utcTimestampSql } from "../../utils/sql-dates.ts";

// V1.6 watch progress (table playback_progress, migration 1797276516843). Primary only: a
// heartbeat is a write, and the GET after a page reload is read-after-write (a lagging replica
// would resume at an older position).

export interface ProgressUpdate {
  positionSeconds: number;
  durationSeconds: number;
  sessionId: string;
  seq: number;
}

export interface StoredProgress {
  positionSeconds: number;
  durationSeconds: number;
  /** RFC 3339 UTC with microseconds. */
  updatedAt: string;
}

export type ProgressWriteOutcome = "written" | "stale" | "not_found";

const PG_FOREIGN_KEY_VIOLATION = "23503";
const MOVIE_FK = "playback_progress_movie_fk";

function isMovieFkViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === PG_FOREIGN_KEY_VIOLATION &&
    "constraint" in error &&
    error.constraint === MOVIE_FK
  );
}

/**
 * Exported for the integration test that measures HOT updates inside one transaction
 * (pg_stat_xact_user_tables); the app uses it only through `upsert`.
 */
export const UPSERT_PROGRESS_SQL = `
  INSERT INTO playback_progress
    (user_id, movie_id, position_seconds, duration_seconds, session_id, seq)
  VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (user_id, movie_id) DO UPDATE
    SET position_seconds = EXCLUDED.position_seconds,
        duration_seconds = EXCLUDED.duration_seconds,
        session_id       = EXCLUDED.session_id,
        seq              = EXCLUDED.seq,
        updated_at       = now()
    WHERE playback_progress.session_id <> EXCLUDED.session_id
       OR EXCLUDED.seq > playback_progress.seq
`;

export const progressRepository = {
  /**
   * One statement, no transaction. The WHERE on the conflict branch drops a heartbeat that
   * arrives after a newer one of the same session (retries, reordered connections): the row
   * keeps the newer position. A different session always takes over (another tab/device, or a
   * reload). Seeking backwards is a normal write: seq grows, the position may shrink.
   *
   * LAB: simplified — a late heartbeat of an OLD session can still take over once from the new
   * one; the new session's next heartbeat (≤ 15 s) wins it back. Production could add a
   * per-session start time from the server to order sessions.
   *
   * Locks: the INSERT branch checks the movie FK with FOR KEY SHARE on the movie row, which does
   * not conflict with a movie PATCH (FOR NO KEY UPDATE); only a movie DELETE waits for it.
   */
  async upsert(userId: string, movieId: string, update: ProgressUpdate): Promise<ProgressWriteOutcome> {
    try {
      const result = await PG.writeQuery(
        UPSERT_PROGRESS_SQL,
        [userId, movieId, update.positionSeconds, update.durationSeconds, update.sessionId, update.seq],
      );
      return result.rowCount === 1 ? "written" : "stale";
    } catch (error) {
      // Only the movie FK: a missing user (deleted between auth and this write) stays an error.
      if (isMovieFkViolation(error)) return "not_found";
      throw error;
    }
  },

  async get(userId: string, movieId: string): Promise<StoredProgress | null> {
    const result = await PG.writeQuery<{
      position_seconds: number;
      duration_seconds: number;
      updated_at: string;
    }>(
      `
        SELECT position_seconds, duration_seconds, ${utcTimestampSql("updated_at")} AS updated_at
        FROM playback_progress
        WHERE user_id = $1 AND movie_id = $2
      `,
      [userId, movieId],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      positionSeconds: row.position_seconds,
      durationSeconds: row.duration_seconds,
      updatedAt: row.updated_at,
    };
  },

  async delete(userId: string, movieId: string): Promise<void> {
    await PG.writeQuery("DELETE FROM playback_progress WHERE user_id = $1 AND movie_id = $2", [
      userId,
      movieId,
    ]);
  },
};
