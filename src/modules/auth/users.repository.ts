import { DatabaseError } from "pg";
import { PG } from "../../infrastructure/postgres.ts";
import type { UserRole } from "./user-input.ts";

// App users (P12.2): writes used by the CLI (scripts/users.ts). Login/session reads come in
// P12.3. Callers pass an already validated, normalized email and a finished password hash.

export class UserExistsError extends Error {
  constructor(email: string) {
    super(`user ${email} already exists`);
    this.name = "UserExistsError";
  }
}

export interface CreatedUser {
  id: string;
  email: string;
  role: UserRole;
}

/** Result of a change that revokes sessions; null = no such user. */
export interface RevokingChange {
  userId: string;
  revokedSessions: number;
}

/** What login needs; read from the primary (a just-created or just-disabled user must count). */
export interface LoginCandidate {
  id: string;
  email: string;
  role: UserRole;
  passwordHash: string;
  disabled: boolean;
}

const UNIQUE_VIOLATION = "23505";

class UsersRepository {
  async findForLogin(email: string): Promise<LoginCandidate | null> {
    const { rows } = await PG.writeQuery<LoginCandidate>(
      `SELECT id, email, role, password_hash AS "passwordHash", disabled_at IS NOT NULL AS disabled
       FROM app_users WHERE email = $1`,
      [email],
    );
    return rows[0] ?? null;
  }

  /**
   * Hash upgrade after a successful login with old params (needsRehash). Conditional on the
   * hash being unchanged: a concurrent set-password wins, and this login then fails the
   * session INSERT's hash check. Returns whether the upgrade was written.
   */
  async upgradePasswordHash(userId: string, oldHash: string, newHash: string): Promise<boolean> {
    const result = await PG.writeQuery(
      "UPDATE app_users SET password_hash = $3 WHERE id = $1 AND password_hash = $2",
      [userId, oldHash, newHash],
    );
    return result.rowCount === 1;
  }

  async createUser(input: { email: string; passwordHash: string; role: UserRole }): Promise<CreatedUser> {
    try {
      const { rows } = await PG.writeQuery<CreatedUser>(
        `INSERT INTO app_users (email, password_hash, role)
         VALUES ($1, $2, $3)
         RETURNING id, email, role`,
        [input.email, input.passwordHash, input.role],
      );
      const row = rows[0];
      if (!row) throw new Error("INSERT ... RETURNING returned no row");
      return row;
    } catch (error: unknown) {
      if (error instanceof DatabaseError && error.code === UNIQUE_VIOLATION && error.constraint === "app_users_email_key") {
        throw new UserExistsError(input.email);
      }
      throw error;
    }
  }

  /**
   * New password and every session of the user revoked, in one transaction: a stolen session
   * must not outlive a password reset (T11).
   */
  async setPassword(email: string, passwordHash: string): Promise<RevokingChange | null> {
    return PG.transaction(async (client) => {
      const updated = await client.query<{ id: string }>(
        "UPDATE app_users SET password_hash = $2 WHERE email = $1 RETURNING id",
        [email, passwordHash],
      );
      const userId = updated.rows[0]?.id;
      if (userId === undefined) return null;

      const deleted = await client.query("DELETE FROM app_sessions WHERE user_id = $1", [userId]);
      return { userId, revokedSessions: deleted.rowCount ?? 0 };
    });
  }

  /**
   * Disable + revoke all sessions in one transaction. Idempotent: an already disabled user
   * keeps the first `disabled_at`, and sessions are deleted again (there should be none).
   *
   * Race with a concurrent login (P12.3 must handle it): the UPDATE takes a FOR NO KEY UPDATE
   * row lock, which does NOT conflict with the FOR KEY SHARE lock the FK check of a session
   * INSERT takes — so a login that read the user before this commit could still insert a
   * session after the DELETE below. The login INSERT must therefore lock the user row
   * FOR SHARE and re-check `disabled_at IS NULL`, and every authenticated request re-checks
   * `disabled_at` as well (defense in depth).
   */
  async disableUser(email: string): Promise<RevokingChange | null> {
    return PG.transaction(async (client) => {
      const updated = await client.query<{ id: string }>(
        `UPDATE app_users SET disabled_at = coalesce(disabled_at, now())
         WHERE email = $1
         RETURNING id`,
        [email],
      );
      const userId = updated.rows[0]?.id;
      if (userId === undefined) return null;

      const deleted = await client.query("DELETE FROM app_sessions WHERE user_id = $1", [userId]);
      return { userId, revokedSessions: deleted.rowCount ?? 0 };
    });
  }
}

export const usersRepository = new UsersRepository();
