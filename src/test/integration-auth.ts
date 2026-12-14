import { newSessionToken } from "../modules/auth/session-token.ts";
import { sessionsRepository } from "../modules/auth/sessions.repository.ts";
import type { UserRole } from "../modules/auth/user-input.ts";
import { usersRepository } from "../modules/auth/users.repository.ts";

// Integration tests of protected routes (P12.4): a real user + session row, so requests go
// through the real session lookup. Call after resetState (which truncates app_users).
// The hash only has to satisfy the DB CHECK — nobody logs in with it.
const TEST_PASSWORD_HASH =
  "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Returns the session token (cookie value) of a fresh user with the given role. */
export async function createTestSession(role: UserRole): Promise<string> {
  const user = await usersRepository.createUser({
    email: `${role}-${Math.random().toString(36).slice(2)}@test.io`,
    passwordHash: TEST_PASSWORD_HASH,
    role,
  });
  const { token, tokenHash } = newSessionToken();
  const created = await sessionsRepository.createSession({
    tokenHash,
    userId: user.id,
    verifiedPasswordHash: TEST_PASSWORD_HASH,
    absoluteTtlSeconds: 3600,
  });
  if (!created) throw new Error("test session was not created");
  return token;
}
