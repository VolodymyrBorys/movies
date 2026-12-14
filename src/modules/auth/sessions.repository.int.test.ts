import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../../infrastructure/postgres.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../../test/integration-db.ts";
import { newSessionToken } from "./session-token.ts";
import { sessionsRepository as repo } from "./sessions.repository.ts";
import { usersRepository } from "./users.repository.ts";

// Integration (P12.3): sessions against real PostgreSQL — creation guarded by the user row
// lock, absolute/idle expiry and touch on the DB clock, revocation, and the login-vs-disable
// race (with a counter-proof that the naive INSERT loses it).

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const HASH = "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER_HASH = "$scrypt$ln=10,r=8,p=1$BBBBBBBBBBBBBBBBBBBBBB$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const IDLE = 1800;
const TOUCH = 60;

async function createBob() {
  return usersRepository.createUser({ email: "bob@example.io", passwordHash: HASH, role: "admin" });
}

async function login(userId: string, verifiedPasswordHash = HASH) {
  const { tokenHash } = newSessionToken();
  const created = await repo.createSession({ tokenHash, userId, verifiedPasswordHash, absoluteTtlSeconds: 43200 });
  return { tokenHash, created };
}

async function sessionRow(tokenHash: Buffer) {
  const { rows } = await PG.writeQuery<{ last_seen_age_s: number; ttl_s: number }>(
    `SELECT extract(epoch FROM now() - last_seen_at)::float8 AS last_seen_age_s,
            extract(epoch FROM expires_at - created_at)::float8 AS ttl_s
     FROM app_sessions WHERE token_hash = $1`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

/** Moves a session back in time (created/last seen/expiry) without breaking the CHECKs. */
async function age(tokenHash: Buffer, set: { createdAgo: string; lastSeenAgo: string; expiresIn: string }) {
  await PG.writeQuery(
    `UPDATE app_sessions
     SET created_at = now() - $2::interval, last_seen_at = now() - $3::interval, expires_at = now() + $4::interval
     WHERE token_hash = $1`,
    [tokenHash, set.createdAgo, set.lastSeenAgo, set.expiresIn],
  );
}

describe("createSession", () => {
  it("inserts for an enabled user with the verified hash; expires_at = absolute TTL", async () => {
    const bob = await createBob();
    const { tokenHash, created } = await login(bob.id);

    expect(created).toBe(true);
    expect((await sessionRow(tokenHash))?.ttl_s).toBeCloseTo(43200, 0);
  });

  it("refuses when the password hash changed since verification", async () => {
    const bob = await createBob();
    await usersRepository.setPassword("bob@example.io", OTHER_HASH);
    expect((await login(bob.id, HASH)).created).toBe(false);
  });

  it("refuses for a disabled user", async () => {
    const bob = await createBob();
    await usersRepository.disableUser("bob@example.io");
    expect((await login(bob.id)).created).toBe(false);
  });
});

describe("findActiveSession", () => {
  it("returns the user with the role from the DB", async () => {
    const bob = await createBob();
    const { tokenHash } = await login(bob.id);

    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toEqual({
      id: bob.id,
      email: "bob@example.io",
      role: "admin",
    });
    await PG.writeQuery("UPDATE app_users SET role = 'viewer' WHERE id = $1", [bob.id]);
    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toMatchObject({ role: "viewer" });
  });

  it("unknown token → null", async () => {
    await expect(repo.findActiveSession(newSessionToken().tokenHash, IDLE, TOUCH)).resolves.toBeNull();
  });

  it("absolute expiry: rejected once expires_at has passed, even if just used", async () => {
    const bob = await createBob();
    const { tokenHash } = await login(bob.id);
    await age(tokenHash, { createdAgo: "13 hours", lastSeenAgo: "1 second", expiresIn: "-1 second" });

    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toBeNull();
  });

  it("idle expiry: rejected when unused for longer than the idle TTL", async () => {
    const bob = await createBob();
    const { tokenHash } = await login(bob.id);
    await age(tokenHash, { createdAgo: "2 hours", lastSeenAgo: `${IDLE + 1} seconds`, expiresIn: "1 hour" });

    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toBeNull();
  });

  it("touch: last_seen_at moves only when older than the touch interval", async () => {
    const bob = await createBob();
    const { tokenHash } = await login(bob.id);

    await age(tokenHash, { createdAgo: "1 hour", lastSeenAgo: `${TOUCH - 30} seconds`, expiresIn: "1 hour" });
    await repo.findActiveSession(tokenHash, IDLE, TOUCH);
    expect((await sessionRow(tokenHash))?.last_seen_age_s).toBeGreaterThan(TOUCH - 31); // not written

    await age(tokenHash, { createdAgo: "1 hour", lastSeenAgo: `${TOUCH + 30} seconds`, expiresIn: "1 hour" });
    await repo.findActiveSession(tokenHash, IDLE, TOUCH);
    expect((await sessionRow(tokenHash))?.last_seen_age_s).toBeLessThan(5); // touched
  });

  it("a rejected (idle) session is not touched back to life", async () => {
    const bob = await createBob();
    const { tokenHash } = await login(bob.id);
    await age(tokenHash, { createdAgo: "2 hours", lastSeenAgo: `${IDLE + 1} seconds`, expiresIn: "1 hour" });

    await repo.findActiveSession(tokenHash, IDLE, TOUCH);
    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toBeNull();
    expect((await sessionRow(tokenHash))?.last_seen_age_s).toBeGreaterThan(IDLE);
  });

  it("disabled user → null even if the session row survived", async () => {
    const bob = await createBob();
    const { tokenHash } = await login(bob.id);
    // Bypass the CLI (which deletes sessions) to prove the per-request check on its own.
    await PG.writeQuery("UPDATE app_users SET disabled_at = now() WHERE id = $1", [bob.id]);

    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toBeNull();
  });
});

describe("deleteSession", () => {
  it("deletes once, then is a no-op", async () => {
    const bob = await createBob();
    const { tokenHash } = await login(bob.id);

    await expect(repo.deleteSession(tokenHash)).resolves.toBe(true);
    await expect(repo.deleteSession(tokenHash)).resolves.toBe(false);
    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toBeNull();
  });
});

describe("login vs disable race (T11)", () => {
  // The app pool sets lock_timeout (PG_LOCK_TIMEOUT_MS, default 500 ms): keep the hold short.
  async function waitUntilSomeoneWaitsOnALock(): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const { rows } = await PG.writeQuery<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if ((rows[0]?.n ?? 0) > 0) return;
      await sleep(5);
    }
    throw new Error("the session INSERT never waited on the user row lock");
  }

  it("createSession waits for an uncommitted disable, then inserts nothing", async () => {
    const bob = await createBob();
    const { tokenHash } = newSessionToken();
    let insert: Promise<boolean> | undefined;

    await PG.transaction(async (client) => {
      await client.query("UPDATE app_users SET disabled_at = now() WHERE id = $1", [bob.id]);
      await client.query("DELETE FROM app_sessions WHERE user_id = $1", [bob.id]);
      // The login verified the password before the disable; now it inserts.
      insert = repo.createSession({ tokenHash, userId: bob.id, verifiedPasswordHash: HASH, absoluteTtlSeconds: 43200 });
      await waitUntilSomeoneWaitsOnALock();
    });

    await expect(insert).resolves.toBe(false);
    expect(await sessionRow(tokenHash)).toBeNull();
  });

  it("counter-proof: the same INSERT without FOR SHARE leaves a session for a disabled user", async () => {
    const bob = await createBob();
    const { tokenHash } = newSessionToken();

    await PG.transaction(async (client) => {
      await client.query("UPDATE app_users SET disabled_at = now() WHERE id = $1", [bob.id]);
      await client.query("DELETE FROM app_sessions WHERE user_id = $1", [bob.id]);
      // Naive version: the FK check takes FOR KEY SHARE, which does not conflict with the
      // UPDATE's FOR NO KEY UPDATE, and the snapshot still shows disabled_at IS NULL.
      const naive = await PG.writeQuery(
        `INSERT INTO app_sessions (token_hash, user_id, expires_at)
         SELECT $1, u.id, now() + interval '12 hours' FROM app_users u
         WHERE u.id = $2 AND u.disabled_at IS NULL AND u.password_hash = $3`,
        [tokenHash, bob.id, HASH],
      );
      expect(naive.rowCount).toBe(1); // did not wait
    });

    // Disable committed, yet a session exists: only the per-request disabled_at check saves it.
    expect(await sessionRow(tokenHash)).not.toBeNull();
    await expect(repo.findActiveSession(tokenHash, IDLE, TOUCH)).resolves.toBeNull();
  });
});
