import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../infrastructure/postgres.ts";
import { usersRepository } from "../modules/auth/users.repository.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../test/integration-db.ts";
import { runIdempotencyCleanup } from "./idempotency-cleanup.ts";

// Integration (P10.7 d): which idempotency keys the cleanup deletes, against real PostgreSQL.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const HASH = "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async function user(): Promise<string> {
  const created = await usersRepository.createUser({ email: "bob@example.io", passwordHash: HASH, role: "admin" });
  return created.id;
}

/** Inserts a completed key; created 25 h ago, expiry relative to now (SQL interval). */
async function key(userId: string, name: string, expiresIn: string): Promise<void> {
  await PG.writeQuery(
    `INSERT INTO idempotency_keys
       (user_id, key, request_hash, route, status_code, response_body, created_at, expires_at)
     VALUES ($1, $2::text, sha256(convert_to($2::text, 'UTF8')),'POST /v1/movies', 201, '{}'::jsonb,
             now() - interval '25 hours', now() + $3::interval)`,
    [userId, name, expiresIn],
  );
}

async function remaining(): Promise<string[]> {
  const { rows } = await PG.writeQuery<{ key: string }>("SELECT key FROM idempotency_keys");
  return rows.map((r) => r.key).sort();
}

describe("runIdempotencyCleanup", () => {
  it("deletes only expired keys, in batches", async () => {
    const bob = await user();
    await key(bob, "expired-1", "-1 hour");
    await key(bob, "expired-2", "-1 second");
    await key(bob, "expired-3", "-2 hours");
    await key(bob, "live", "1 hour");

    await expect(runIdempotencyCleanup({ batchSize: 2, pauseBetweenBatchesMs: 0 })).resolves.toEqual({
      deleted: 3,
      outcome: "completed",
    });
    expect(await remaining()).toEqual(["live"]);
  });

  it("skips a key another transaction holds locked instead of waiting", async () => {
    const bob = await user();
    await key(bob, "locked", "-1 hour");
    await key(bob, "free", "-2 hours");

    await PG.transaction(async (client) => {
      await client.query("SELECT 1 FROM idempotency_keys WHERE key = 'locked' FOR UPDATE");
      const result = await runIdempotencyCleanup({ pauseBetweenBatchesMs: 0 });
      expect(result).toEqual({ deleted: 1, outcome: "completed" });
    });
    expect(await remaining()).toEqual(["locked"]);
  });

  it("never deletes an expired key that an in-flight request is taking over", async () => {
    const bob = await user();
    await key(bob, "reused", "-1 hour");

    // Same statement shape as claimKey: the takeover locks the row until its transaction ends.
    await PG.transaction(async (client) => {
      const claimed = await client.query(
        `INSERT INTO idempotency_keys (user_id, key, request_hash, route, expires_at)
         VALUES ($1, 'reused', sha256('other'::bytea), 'POST /v1/movies', now() + interval '24 hours')
         ON CONFLICT (user_id, key) DO UPDATE
           SET request_hash = EXCLUDED.request_hash, status_code = NULL, response_body = NULL,
               created_at = now(), expires_at = EXCLUDED.expires_at
           WHERE idempotency_keys.expires_at <= now()
         RETURNING 1`,
        [bob],
      );
      expect(claimed.rows).toHaveLength(1);
      await expect(runIdempotencyCleanup({ pauseBetweenBatchesMs: 0 })).resolves.toEqual({
        deleted: 0,
        outcome: "completed",
      });
    });
    expect(await remaining()).toEqual(["reused"]);
  });
});
