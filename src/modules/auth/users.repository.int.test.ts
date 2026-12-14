import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../../infrastructure/postgres.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../../test/integration-db.ts";
import { UserExistsError, usersRepository as repo } from "./users.repository.ts";

// Integration (P12.2): app_users / app_sessions against real PostgreSQL — CLI writes, session
// revocation in the same transaction, and the CHECK constraints of the P12.1 migration.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

// Format only matters to the DB CHECK here; hashing is covered by password.test.ts.
const HASH_A = "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const HASH_B = "$scrypt$ln=10,r=8,p=1$BBBBBBBBBBBBBBBBBBBBBB$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

async function insertSession(userId: string, expiresInSeconds = 3600): Promise<Buffer> {
  const tokenHash = createHash("sha256").update(randomBytes(32)).digest();
  await PG.writeQuery(
    `INSERT INTO app_sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3))`,
    [tokenHash, userId, expiresInSeconds],
  );
  return tokenHash;
}

async function sessionCount(userId: string): Promise<number> {
  const { rows } = await PG.writeQuery<{ n: number }>(
    "SELECT count(*)::int AS n FROM app_sessions WHERE user_id = $1",
    [userId],
  );
  return rows[0]?.n ?? -1;
}

describe("usersRepository.createUser", () => {
  it("creates a user with the given role; email is unique", async () => {
    const user = await repo.createUser({ email: "bob@example.io", passwordHash: HASH_A, role: "admin" });
    expect(user).toMatchObject({ email: "bob@example.io", role: "admin" });
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);

    await expect(
      repo.createUser({ email: "bob@example.io", passwordHash: HASH_B, role: "viewer" }),
    ).rejects.toBeInstanceOf(UserExistsError);
  });
});

describe("usersRepository.setPassword", () => {
  it("replaces the hash and revokes every session of that user only", async () => {
    const bob = await repo.createUser({ email: "bob@example.io", passwordHash: HASH_A, role: "viewer" });
    const eve = await repo.createUser({ email: "eve@example.io", passwordHash: HASH_A, role: "viewer" });
    await insertSession(bob.id);
    await insertSession(bob.id);
    await insertSession(eve.id);

    await expect(repo.setPassword("bob@example.io", HASH_B)).resolves.toEqual({ userId: bob.id, revokedSessions: 2 });

    const { rows } = await PG.writeQuery<{ password_hash: string }>(
      "SELECT password_hash FROM app_users WHERE id = $1",
      [bob.id],
    );
    expect(rows[0]?.password_hash).toBe(HASH_B);
    expect(await sessionCount(bob.id)).toBe(0);
    expect(await sessionCount(eve.id)).toBe(1);
  });

  it("unknown email → null, nothing changed", async () => {
    await expect(repo.setPassword("nobody@example.io", HASH_B)).resolves.toBeNull();
  });
});

describe("usersRepository.disableUser", () => {
  it("sets disabled_at once, revokes sessions, and is idempotent", async () => {
    const bob = await repo.createUser({ email: "bob@example.io", passwordHash: HASH_A, role: "viewer" });
    await insertSession(bob.id);

    await expect(repo.disableUser("bob@example.io")).resolves.toEqual({ userId: bob.id, revokedSessions: 1 });
    const first = await PG.writeQuery<{ disabled_at: string }>(
      "SELECT disabled_at::text FROM app_users WHERE id = $1",
      [bob.id],
    );
    expect(first.rows[0]?.disabled_at).not.toBeNull();

    await expect(repo.disableUser("bob@example.io")).resolves.toEqual({ userId: bob.id, revokedSessions: 0 });
    const second = await PG.writeQuery<{ disabled_at: string }>(
      "SELECT disabled_at::text FROM app_users WHERE id = $1",
      [bob.id],
    );
    expect(second.rows[0]?.disabled_at).toBe(first.rows[0]?.disabled_at);
  });

  it("unknown email → null", async () => {
    await expect(repo.disableUser("nobody@example.io")).resolves.toBeNull();
  });
});

describe("app_users / app_sessions constraints", () => {
  const insertUser = (email: string, hash = HASH_A, role = "viewer") =>
    PG.writeQuery("INSERT INTO app_users (email, password_hash, role) VALUES ($1, $2, $3)", [email, hash, role]);

  it.each([
    ["non-normalized email", () => insertUser("Bob@example.io"), "app_users_email_normalized"],
    ["email with surrounding space", () => insertUser(" bob@example.io"), "app_users_email_normalized"],
    ["email without @", () => insertUser("bob.example.io"), "app_users_email_shape"],
    ["unknown role", () => insertUser("bob@example.io", HASH_A, "root"), "app_users_role_valid"],
    ["non-scrypt hash", () => insertUser("bob@example.io", "$2b$10$abc"), "app_users_password_hash_scrypt"],
  ])("rejects %s", async (_name, insert, constraint) => {
    await expect(insert()).rejects.toMatchObject({ code: "23514", constraint });
  });

  it("rejects a token hash that is not 32 bytes and an expiry before creation", async () => {
    const bob = await repo.createUser({ email: "bob@example.io", passwordHash: HASH_A, role: "viewer" });

    await expect(
      PG.writeQuery(
        "INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
        [randomBytes(16), bob.id],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "app_sessions_token_hash_sha256" });

    await expect(insertSession(bob.id, -1)).rejects.toMatchObject({
      code: "23514",
      constraint: "app_sessions_expires_after_created",
    });
  });

  it("deleting a user cascades to their sessions", async () => {
    const bob = await repo.createUser({ email: "bob@example.io", passwordHash: HASH_A, role: "viewer" });
    await insertSession(bob.id);
    await PG.writeQuery("DELETE FROM app_users WHERE id = $1", [bob.id]);
    expect(await sessionCount(bob.id)).toBe(0);
  });
});
