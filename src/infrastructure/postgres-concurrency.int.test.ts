import { setTimeout as sleep } from "node:timers/promises";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "./postgres.ts";
import {
  insertMovie,
  resetState,
  startInfrastructure,
  stopInfrastructure,
} from "../test/integration-db.ts";

// P3.4 — concurrency anomalies and their fixes, against real PostgreSQL (READ COMMITTED is the
// server default and what PG.transaction uses). Learning tests: they pin down database
// behaviour, not app code. The app's own fix (compare-and-set + If-Match → 412) is covered in
// src/routes/movies.int.test.ts → "optimistic concurrency".

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

/** Resolves for everyone once `parties` callers have arrived; later calls pass straight through. */
function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    arrived += 1;
    if (arrived >= parties) release();
    return opened;
  };
}

function sqlState(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

describe("read-modify-write: lost update vs SELECT … FOR UPDATE (P3.4a)", () => {
  const writers = 8;
  // Time between the read and the write: the window for interleaving. The last FOR UPDATE
  // waiter blocks (writers - 1) × holdMs inside one statement — keep it under the app's
  // statement_timeout (2 s).
  const holdMs = 100;

  // Open the connections first: connection setup time would otherwise stagger the reads and
  // let an early writer commit before a late one has read.
  beforeEach(async () => {
    await Promise.all(
      Array.from({ length: writers }, () => PG.transaction((c) => c.query("SELECT pg_sleep(0.01)"))),
    );
  });

  async function durationAndVersion(id: string) {
    const { rows } = await PG.writeQuery<{ duration_minutes: number; version: number }>(
      "SELECT duration_minutes, version FROM movies WHERE id = $1",
      [id],
    );
    return rows[0];
  }

  /** Reads duration, computes +1 in JS, writes it back — the pattern that loses updates. */
  function addOneMinute(id: string, lock: "none" | "for_update") {
    return PG.transaction(async (client: PoolClient) => {
      // The queue on the row lock IS the behaviour under test: the last waiter blocks
      // ~(writers - 1) × holdMs ≈ 700 ms, over the app's lock_timeout (500 ms since P3.5,
      // which would abort it with 55P03 — covered in the P3.5 tests below).
      if (lock === "for_update") await client.query("SET LOCAL lock_timeout = '5s'");
      const { rows } = await client.query<{ duration_minutes: number }>(
        `SELECT duration_minutes FROM movies WHERE id = $1 ${lock === "for_update" ? "FOR UPDATE" : ""}`,
        [id],
      );
      await sleep(holdMs);
      await client.query(
        "UPDATE movies SET duration_minutes = $2, version = version + 1 WHERE id = $1",
        [id, rows[0]!.duration_minutes + 1],
      );
    });
  }

  it("without a lock, 8 concurrent increments leave +1: seven updates are lost", async () => {
    const id = await insertMovie({ createdAt: "2026-01-01T00:00:00.000000Z", version: 1 });
    const before = await durationAndVersion(id);

    const started = performance.now();
    await Promise.all(Array.from({ length: writers }, () => addOneMinute(id, "none")));
    const elapsedMs = performance.now() - started;

    const after = await durationAndVersion(id);
    // Every writer read the same value before anyone committed, so each wrote before + 1.
    expect(after?.duration_minutes).toBe(before!.duration_minutes + 1);
    // `version = version + 1` is evaluated in SQL on the latest row (the waiter re-reads it
    // after the lock): all 8 bumps count. The ETag moved 8 times, the data only once.
    expect(after?.version).toBe(before!.version + writers);
    // No waiting: the reads did not lock, the writers overlapped.
    expect(elapsedMs).toBeLessThan(writers * holdMs);
  });

  it("with SELECT … FOR UPDATE they queue on the row lock: +8, nothing lost, 8× the latency", async () => {
    const id = await insertMovie({ createdAt: "2026-01-01T00:00:00.000000Z", version: 1 });
    const before = await durationAndVersion(id);

    const started = performance.now();
    await Promise.all(Array.from({ length: writers }, () => addOneMinute(id, "for_update")));
    const elapsedMs = performance.now() - started;

    const after = await durationAndVersion(id);
    expect(after?.duration_minutes).toBe(before!.duration_minutes + writers);
    expect(after?.version).toBe(before!.version + writers);
    // Serialized: each writer holds the lock for holdMs while the others wait.
    expect(elapsedMs).toBeGreaterThanOrEqual(writers * holdMs * 0.9);
  });
});

describe("write skew: READ COMMITTED vs SERIALIZABLE (P3.4b)", () => {
  // Invariant: at least one doctor stays on call. Each transaction checks it, then takes only
  // ITS OWN doctor off call — the two writes touch different rows, so no row lock conflicts.
  // Test-only table (created and dropped here, never in migrations).

  beforeAll(async () => {
    await PG.writeQuery(
      "CREATE TABLE IF NOT EXISTS p3_on_call (doctor text PRIMARY KEY, on_call boolean NOT NULL)",
    );
  });
  afterAll(async () => {
    await PG.writeQuery("DROP TABLE IF EXISTS p3_on_call");
  });
  beforeEach(async () => {
    await PG.writeQuery("TRUNCATE p3_on_call");
    await PG.writeQuery("INSERT INTO p3_on_call VALUES ('alice', true), ('bob', true)");
  });

  async function onCallCount(): Promise<number> {
    const { rows } = await PG.writeQuery<{ n: number }>(
      "SELECT count(*)::int AS n FROM p3_on_call WHERE on_call",
    );
    return rows[0]!.n;
  }

  /** Check-then-act; `afterRead` holds both transactions until both have read the count. */
  function goOffCall(
    doctor: string,
    isolation: "read committed" | "serializable",
    afterRead: () => Promise<void>,
  ): Promise<"off" | "declined"> {
    return PG.transaction(async (client) => {
      await client.query(`SET TRANSACTION ISOLATION LEVEL ${isolation.toUpperCase()}`);
      const { rows } = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM p3_on_call WHERE on_call",
      );
      await afterRead();
      if (rows[0]!.n < 2) return "declined";
      await client.query("UPDATE p3_on_call SET on_call = false WHERE doctor = $1", [doctor]);
      return "off";
    });
  }

  /**
   * Re-runs the WHOLE transaction on serialization_failure (40001), bounded, with jittered
   * backoff. LAB: simplified — production would also retry 40P01 (deadlock) and cap total time.
   */
  async function withSerializableRetry<T>(
    fn: () => Promise<T>,
    attempts: { count: number },
    maxAttempts = 3,
  ): Promise<T> {
    for (;;) {
      attempts.count += 1;
      try {
        return await fn();
      } catch (error) {
        if (sqlState(error) !== "40001" || attempts.count >= maxAttempts) throw error;
        await sleep(10 * 2 ** (attempts.count - 1) * (0.5 + Math.random()));
      }
    }
  }

  it("READ COMMITTED: both see two on call, both leave — the invariant is broken", async () => {
    const bothRead = barrier(2);

    const results = await Promise.all([
      goOffCall("alice", "read committed", bothRead),
      goOffCall("bob", "read committed", bothRead),
    ]);

    expect(results).toEqual(["off", "off"]);
    expect(await onCallCount()).toBe(0);
  });

  it("SERIALIZABLE: one transaction fails with 40001, the invariant holds", async () => {
    const bothRead = barrier(2);

    const results = await Promise.allSettled([
      goOffCall("alice", "serializable", bothRead),
      goOffCall("bob", "serializable", bothRead),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.map((r) => r.value)).toEqual(["off"]);
    expect(rejected.map((r) => sqlState(r.reason))).toEqual(["40001"]);
    expect(await onCallCount()).toBe(1);
  });

  it("SERIALIZABLE + bounded retry: the loser re-runs, sees one on call and declines", async () => {
    const bothRead = barrier(2); // blocks only the first attempts; retries pass through
    const alice = { count: 0 };
    const bob = { count: 0 };

    const results = await Promise.all([
      withSerializableRetry(() => goOffCall("alice", "serializable", bothRead), alice),
      withSerializableRetry(() => goOffCall("bob", "serializable", bothRead), bob),
    ]);

    expect([...results].sort()).toEqual(["declined", "off"]);
    expect([alice.count, bob.count].sort()).toEqual([1, 2]);
    expect(await onCallCount()).toBe(1);
  });
});

describe("lock_timeout on the app pool (P3.5)", () => {
  it("a statement waiting on a row lock fails with 55P03 after ~lock_timeout, not statement_timeout", async () => {
    const id = await insertMovie({ createdAt: "2026-01-01T00:00:00.000000Z", version: 1 });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });

    // Holds the row lock for 1.5 s (idle in transaction: no statement runs meanwhile).
    const holder = PG.transaction(async (client) => {
      await client.query("SELECT id FROM movies WHERE id = $1 FOR UPDATE", [id]);
      locked();
      await sleep(1_500);
    });
    await lockTaken;

    const started = performance.now();
    const error = await PG.writeQuery("UPDATE movies SET version = version + 1 WHERE id = $1", [id]).then(
      () => null,
      (e: unknown) => e,
    );
    const elapsedMs = performance.now() - started;
    await holder;

    expect(sqlState(error)).toBe("55P03");
    // Default PG_LOCK_TIMEOUT_MS = 500; statement_timeout (2 s) would have ended it later.
    expect(elapsedMs).toBeGreaterThanOrEqual(450);
    expect(elapsedMs).toBeLessThan(1_500);
  });
});
