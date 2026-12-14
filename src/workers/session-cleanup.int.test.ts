import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../infrastructure/postgres.ts";
import { newSessionToken } from "../modules/auth/session-token.ts";
import { usersRepository } from "../modules/auth/users.repository.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../test/integration-db.ts";
import { runSessionCleanup } from "./session-cleanup.ts";

// Integration (P12.6): which sessions the cleanup deletes, against real PostgreSQL.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const HASH = "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

/** Inserts a session with times relative to now (intervals as SQL strings). */
async function session(userId: string, t: { createdAgo: string; lastSeenAgo: string; expiresIn: string }) {
  const { tokenHash } = newSessionToken();
  await PG.writeQuery(
    `INSERT INTO app_sessions (token_hash, user_id, created_at, last_seen_at, expires_at)
     VALUES ($1, $2, now() - $3::interval, now() - $4::interval, now() + $5::interval)`,
    [tokenHash, userId, t.createdAgo, t.lastSeenAgo, t.expiresIn],
  );
  return tokenHash;
}

async function remaining(): Promise<string[]> {
  const { rows } = await PG.writeQuery<{ h: string }>("SELECT encode(token_hash, 'hex') AS h FROM app_sessions");
  return rows.map((r) => r.h).sort();
}

describe("runSessionCleanup", () => {
  it("deletes only sessions past their absolute expiry; idle-expired and live ones stay", async () => {
    const bob = await usersRepository.createUser({ email: "bob@example.io", passwordHash: HASH, role: "viewer" });
    await session(bob.id, { createdAgo: "13 hours", lastSeenAgo: "2 hours", expiresIn: "-1 hour" }); // expired
    await session(bob.id, { createdAgo: "13 hours", lastSeenAgo: "1 minute", expiresIn: "-1 second" }); // expired
    const idle = await session(bob.id, { createdAgo: "3 hours", lastSeenAgo: "2 hours", expiresIn: "9 hours" });
    const live = await session(bob.id, { createdAgo: "1 hour", lastSeenAgo: "1 minute", expiresIn: "11 hours" });

    await expect(runSessionCleanup({ batchSize: 1, pauseBetweenBatchesMs: 0 })).resolves.toEqual({
      deleted: 2,
      outcome: "completed",
    });
    expect(await remaining()).toEqual([idle.toString("hex"), live.toString("hex")].sort());
  });

  it("skips a row another transaction holds locked instead of waiting", async () => {
    const bob = await usersRepository.createUser({ email: "bob@example.io", passwordHash: HASH, role: "viewer" });
    const locked = await session(bob.id, { createdAgo: "13 hours", lastSeenAgo: "2 hours", expiresIn: "-1 hour" });
    await session(bob.id, { createdAgo: "13 hours", lastSeenAgo: "2 hours", expiresIn: "-2 hours" });

    await PG.transaction(async (client) => {
      await client.query("SELECT 1 FROM app_sessions WHERE token_hash = $1 FOR UPDATE", [locked]);
      const result = await runSessionCleanup({ pauseBetweenBatchesMs: 0 });
      expect(result).toEqual({ deleted: 1, outcome: "completed" });
    });
    expect(await remaining()).toEqual([locked.toString("hex")]);
  });
});
