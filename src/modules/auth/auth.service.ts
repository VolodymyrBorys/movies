import { sessionConfig, type SessionConfig } from "../../config/auth.ts";
import { logger } from "../../infrastructure/logger.ts";
import {
  hashPassword,
  needsRehash,
  PasswordHashFormatError,
  verifyPassword,
} from "./password.ts";
import { hashSessionToken, newSessionToken } from "./session-token.ts";
import { sessionsRepository, type SessionUser } from "./sessions.repository.ts";
import { normalizeEmail } from "./user-input.ts";
import { usersRepository } from "./users.repository.ts";

// Login / session logic (P12.3), HTTP-free. Threat model T3/T8/T10/T11 in docs/progress/auth.md.
//
// Every failed login looks the same to the client (one result, one status, one code), and
// takes about the same time: unknown emails and disabled users still run one scrypt
// verification (T3, user enumeration). The reason is logged for operators (never the email).

/**
 * Verified against when the email is unknown, so the response time matches a wrong
 * password. A hash of a random, discarded password — not a secret. Must use the current
 * params (unit test: `needsRehash(DUMMY_PASSWORD_HASH) === false`), otherwise unknown
 * emails would be measurably faster or slower.
 */
export const DUMMY_PASSWORD_HASH =
  "$scrypt$ln=15,r=8,p=3$-L6hvWEmzkSzYhjqokPqWA$jHVocK1SYDc2K-n4CRIfVmyYqP578h6ob8dwRT2Qe_g";

export type LoginFailureReason = "unknown_user" | "wrong_password" | "disabled" | "changed_during_login" | "broken_hash";

export type LoginResult =
  | { kind: "ok"; token: string; user: SessionUser; maxAgeSeconds: number }
  | { kind: "invalid"; reason: LoginFailureReason };

export interface AuthServiceDeps {
  users: Pick<typeof usersRepository, "findForLogin" | "upgradePasswordHash">;
  sessions: Pick<typeof sessionsRepository, "createSession" | "findActiveSession" | "deleteSession">;
  verifyPassword: typeof verifyPassword;
  hashPassword: typeof hashPassword;
  config: SessionConfig;
}

export class AuthService {
  private readonly deps: AuthServiceDeps;

  constructor(deps: AuthServiceDeps) {
    this.deps = deps;
  }

  async login(emailInput: string, password: string): Promise<LoginResult> {
    const { users, sessions, config } = this.deps;
    const user = await users.findForLogin(normalizeEmail(emailInput));

    if (user === null) {
      await this.deps.verifyPassword(password, DUMMY_PASSWORD_HASH);
      return { kind: "invalid", reason: "unknown_user" };
    }

    let verified: boolean;
    try {
      verified = await this.deps.verifyPassword(password, user.passwordHash);
    } catch (error: unknown) {
      if (!(error instanceof PasswordHashFormatError)) throw error;
      // Data problem (corrupted/foreign hash): operators must see it; the client must not.
      logger.error({ err: error, userId: user.id }, "Stored password hash is unreadable");
      return { kind: "invalid", reason: "broken_hash" };
    }

    // Disabled is checked after the verification so it takes the same time as any failure.
    if (user.disabled) return { kind: "invalid", reason: "disabled" };
    if (!verified) return { kind: "invalid", reason: "wrong_password" };

    // Upgrade old params now that the plain password is at hand. Best effort: a lost race
    // with set-password leaves the old hash, and the session INSERT below then refuses.
    let currentHash = user.passwordHash;
    if (needsRehash(user.passwordHash)) {
      const upgraded = await this.deps.hashPassword(password);
      if (await users.upgradePasswordHash(user.id, user.passwordHash, upgraded)) currentHash = upgraded;
    }

    // Always a NEW token: a token the client already had is never promoted to a session
    // (session fixation, T8).
    const { token, tokenHash } = newSessionToken();
    const created = await sessions.createSession({
      tokenHash,
      userId: user.id,
      verifiedPasswordHash: currentHash,
      absoluteTtlSeconds: config.absoluteTtlSeconds,
    });
    if (!created) return { kind: "invalid", reason: "changed_during_login" };

    return {
      kind: "ok",
      token,
      user: { id: user.id, email: user.email, role: user.role },
      maxAgeSeconds: config.absoluteTtlSeconds,
    };
  }

  /** The session's user, or null for no/expired/idle/revoked sessions and disabled users. */
  async authenticate(token: string): Promise<SessionUser | null> {
    const { config } = this.deps;
    return this.deps.sessions.findActiveSession(
      hashSessionToken(token),
      config.idleTtlSeconds,
      config.touchIntervalSeconds,
    );
  }

  async logout(token: string): Promise<void> {
    await this.deps.sessions.deleteSession(hashSessionToken(token));
  }
}

export const authService = new AuthService({
  users: usersRepository,
  sessions: sessionsRepository,
  verifyPassword,
  hashPassword,
  config: sessionConfig,
});
