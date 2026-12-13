import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../infrastructure/postgres.ts";
import { reviewJobProcessingRepository } from "../modules/reviews/review-job-processing.repository.ts";
import {
  insertMovie,
  resetState,
  startInfrastructure,
  stopInfrastructure,
} from "../test/integration-db.ts";
import { runReviewReconciliation } from "./review-reconciliation.ts";

// Integration (P5.4b): which review jobs the reconciliation re-enqueues or fails, against real
// PostgreSQL (CHECK constraints of review_jobs, partial index, SKIP LOCKED, outbox row).

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const FAST = { pauseBetweenBatchesMs: 0 };

interface JobRow {
  status: string;
  attempts: number;
  reconcile_count: number;
  locked_by: string | null;
  finished_at: Date | null;
  last_error: string | null;
  state_changed_at: Date;
}

/** SQL fragments are test constants, never input. `changedAgo` e.g. '20 minutes'. */
async function insertJob(
  movieId: string,
  fields: {
    status?: "queued" | "running" | "succeeded" | "failed" | "superseded";
    changedAgo?: string;
    reconcileCount?: number;
    lockedUntilSql?: string;
    attempts?: number;
  } = {},
): Promise<string> {
  const status = fields.status ?? "queued";
  const running = status === "running";
  const terminal = ["succeeded", "failed", "superseded"].includes(status);
  const { rows } = await PG.writeQuery<{ id: string }>(
    `
      INSERT INTO review_jobs
        (movie_id, movie_version, status, attempts, locked_by, locked_until,
         review, model, finished_at, state_changed_at, reconcile_count)
      VALUES ($1, 1, $2, $3, $4, ${running ? (fields.lockedUntilSql ?? "now() - interval '10 minutes'") : "NULL"},
              $5, $5, ${terminal ? "now()" : "NULL"}, now() - $6::interval, $7)
      RETURNING id
    `,
    [
      movieId,
      status,
      fields.attempts ?? 1,
      running ? "worker-dead:token" : null,
      status === "succeeded" ? "done" : null,
      fields.changedAgo ?? "20 minutes",
      fields.reconcileCount ?? 0,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("insertJob returned no id");
  return id;
}

async function job(id: string): Promise<JobRow> {
  const { rows } = await PG.writeQuery<JobRow>("SELECT * FROM review_jobs WHERE id = $1", [id]);
  const row = rows[0];
  if (row === undefined) throw new Error(`job ${id} not found`);
  return row;
}

async function outboxJobIds(): Promise<string[]> {
  const { rows } = await PG.writeQuery<{ job_id: string; routing_key: string }>(
    "SELECT payload->>'jobId' AS job_id, routing_key FROM message_outbox ORDER BY id",
  );
  expect(rows.every((r) => r.routing_key === "review.requested")).toBe(true);
  return rows.map((r) => r.job_id);
}

async function movie(): Promise<string> {
  return insertMovie({ createdAt: "2026-01-01T00:00:00Z" });
}

describe("runReviewReconciliation", () => {
  it("re-enqueues a stuck queued job: outbox message, count + 1, fresh state_changed_at", async () => {
    const movieId = await movie();
    const id = await insertJob(movieId, { changedAgo: "20 minutes" });

    await expect(runReviewReconciliation(FAST)).resolves.toEqual({
      requeued: 1,
      failed: 0,
      outcome: "completed",
    });

    const row = await job(id);
    expect(row).toMatchObject({ status: "queued", reconcile_count: 1, attempts: 1 });
    expect(Date.now() - row.state_changed_at.getTime()).toBeLessThan(60_000);
    expect(await outboxJobIds()).toEqual([id]);
    const { rows } = await PG.writeQuery<{ payload: unknown }>("SELECT payload FROM message_outbox");
    expect(rows[0]?.payload).toEqual({ schemaVersion: 1, jobId: id, movieId, movieVersion: 1 });
  });

  it("moves a running job with an expired lease back to queued and re-enqueues it", async () => {
    const movieId = await movie();
    const id = await insertJob(movieId, { status: "running", changedAgo: "20 minutes" });

    await runReviewReconciliation(FAST);

    expect(await job(id)).toMatchObject({ status: "queued", locked_by: null, reconcile_count: 1 });
    expect(await outboxJobIds()).toEqual([id]);
  });

  it("leaves fresh jobs, running jobs with a live lease and terminal jobs alone", async () => {
    const movieId = await movie();
    const otherMovie = await movie();
    const fresh = await insertJob(movieId, { changedAgo: "5 minutes" });
    // Stale by time but the lease is still live: someone holds it.
    const leased = await insertJob(otherMovie, {
      status: "running",
      changedAgo: "20 minutes",
      lockedUntilSql: "now() + interval '1 minute'",
    });
    const succeeded = await insertJob(await movie(), { status: "succeeded", changedAgo: "2 hours" });
    const failed = await insertJob(await movie(), { status: "failed", changedAgo: "2 hours" });

    await expect(runReviewReconciliation(FAST)).resolves.toEqual({
      requeued: 0,
      failed: 0,
      outcome: "completed",
    });
    expect((await job(fresh)).reconcile_count).toBe(0);
    expect((await job(leased)).status).toBe("running");
    expect((await job(succeeded)).status).toBe("succeeded");
    expect((await job(failed)).status).toBe("failed");
    expect(await outboxJobIds()).toEqual([]);
  });

  it("fails a job that reached the re-enqueue limit, without a message", async () => {
    const movieId = await movie();
    const id = await insertJob(movieId, { reconcileCount: 3 });

    await expect(runReviewReconciliation(FAST)).resolves.toEqual({
      requeued: 0,
      failed: 1,
      outcome: "completed",
    });
    const row = await job(id);
    expect(row.status).toBe("failed");
    expect(row.finished_at).not.toBeNull();
    expect(row.last_error).toBe("reconciliation: no delivery after 3 re-enqueues");
    expect(await outboxJobIds()).toEqual([]);
  });

  it("does not re-enqueue the same job again before the threshold passes", async () => {
    const id = await insertJob(await movie());

    await runReviewReconciliation(FAST);
    await runReviewReconciliation(FAST);

    expect((await job(id)).reconcile_count).toBe(1);
    expect(await outboxJobIds()).toEqual([id]);
  });

  it("works in batches", async () => {
    for (let i = 0; i < 5; i++) await insertJob(await movie());

    await expect(runReviewReconciliation({ ...FAST, batchSize: 2 })).resolves.toEqual({
      requeued: 5,
      failed: 0,
      outcome: "completed",
    });
    expect(await outboxJobIds()).toHaveLength(5);
  });

  it("skips a job another transaction holds locked (a claim in flight) instead of waiting", async () => {
    const locked = await insertJob(await movie());
    const free = await insertJob(await movie());

    await PG.transaction(async (client) => {
      await client.query("SELECT 1 FROM review_jobs WHERE id = $1 FOR UPDATE", [locked]);
      await expect(runReviewReconciliation(FAST)).resolves.toMatchObject({ requeued: 1 });
    });

    expect((await job(locked)).reconcile_count).toBe(0);
    expect(await outboxJobIds()).toEqual([free]);
  });

  it("every consumer transition refreshes state_changed_at (claim, release)", async () => {
    const id = await insertJob(await movie(), { changedAgo: "20 minutes" });

    const claim = await reviewJobProcessingRepository.claim(id, {
      workerId: "worker-a",
      leaseSeconds: 120,
      maxAttempts: 5,
    });
    if (claim.kind !== "claimed") throw new Error(`expected claimed, got ${claim.kind}`);
    expect(Date.now() - (await job(id)).state_changed_at.getTime()).toBeLessThan(60_000);

    await PG.writeQuery(
      "UPDATE review_jobs SET state_changed_at = now() - interval '20 minutes' WHERE id = $1",
      [id],
    );
    await reviewJobProcessingRepository.release(id, claim.leaseToken, "transient");

    const row = await job(id);
    expect(row.status).toBe("queued");
    expect(Date.now() - row.state_changed_at.getTime()).toBeLessThan(60_000);
    // A just-released job (its retry copy is in a TTL queue) is not stuck.
    await expect(runReviewReconciliation(FAST)).resolves.toMatchObject({ requeued: 0 });
  });
});
