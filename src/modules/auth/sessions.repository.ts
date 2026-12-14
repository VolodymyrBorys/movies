import { PG } from "../../infrastructure/postgres.ts";
import type { UserRole } from "./user-input.ts";

// Server-side sessions (P12.3) in `app_sessions`, keyed by sha256(token). Every query runs on
// the PRIMARY (PG.writeQuery): right after login the next request must find the session —
// replica lag would turn it into a 401. Times come from the DB clock (`now()`), never the
// app's, so API replicas cannot disagree about expiry.

export interface SessionUser {
  id: string;
  email: string;
  role: UserRole;
}

class SessionsRepository {
  /**
   * Inserts a session only if the user is still enabled AND still has the password hash the
   * login just verified — in the same statement, with the user row locked FOR SHARE.
   *
   * Why the lock (race with `users:disable` / `users:set-password`): their UPDATE takes
   * FOR NO KEY UPDATE on the user row. The FK check of a plain INSERT takes only FOR KEY
   * SHARE, which does not conflict, so a login that verified the password before the
   * disable committed could insert its session after the disable's DELETE — a live session
   * for a disabled user. FOR SHARE conflicts with FOR NO KEY UPDATE: the INSERT waits for
   * the disable to commit, then re-evaluates the WHERE on the new row version (READ
   * COMMITTED) and inserts nothing. Proven in sessions.repository.int.test.ts.
   *
   * Returns false when the user was disabled or the password changed meanwhile.
   */
  async createSession(input: {
    tokenHash: Buffer;
    userId: string;
    verifiedPasswordHash: string;
    absoluteTtlSeconds: number;
  }): Promise<boolean> {
    const result = await PG.writeQuery(
      `INSERT INTO app_sessions (token_hash, user_id, expires_at)
       SELECT $1, u.id, now() + make_interval(secs => $4)
       FROM app_users u
       WHERE u.id = $2 AND u.disabled_at IS NULL AND u.password_hash = $3
       FOR SHARE OF u`,
      [input.tokenHash, input.userId, input.verifiedPasswordHash, input.absoluteTtlSeconds],
    );
    return result.rowCount === 1;
  }

  /**
   * The session's user if the session is valid now: not past `expires_at` (absolute), used
   * within the idle TTL, user not disabled (checked on every request — defense in depth for
   * T11). Role comes from the DB on every request, never from the cookie (T10).
   *
   * Touch: `last_seen_at` is moved to now() only when older than the touch interval, in the
   * same statement (data-modifying CTE) — at most one write per session per interval.
   */
  async findActiveSession(
    tokenHash: Buffer,
    idleTtlSeconds: number,
    touchIntervalSeconds: number,
  ): Promise<SessionUser | null> {
    const { rows } = await PG.writeQuery<SessionUser>(
      `WITH active AS (
         SELECT s.token_hash, s.last_seen_at, u.id, u.email, u.role
         FROM app_sessions s
         JOIN app_users u ON u.id = s.user_id
         WHERE s.token_hash = $1
           AND s.expires_at > now()
           AND s.last_seen_at > now() - make_interval(secs => $2)
           AND u.disabled_at IS NULL
       ), touched AS (
         UPDATE app_sessions s SET last_seen_at = now()
         FROM active a
         WHERE s.token_hash = a.token_hash
           AND a.last_seen_at < now() - make_interval(secs => $3)
       )
       SELECT id, email, role FROM active`,
      [tokenHash, idleTtlSeconds, touchIntervalSeconds],
    );
    return rows[0] ?? null;
  }

  /** Logout. Idempotent: an unknown or already deleted token is not an error. */
  async deleteSession(tokenHash: Buffer): Promise<boolean> {
    const result = await PG.writeQuery("DELETE FROM app_sessions WHERE token_hash = $1", [tokenHash]);
    return result.rowCount === 1;
  }
}

export const sessionsRepository = new SessionsRepository();
