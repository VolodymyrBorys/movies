import { setTimeout as sleep } from "node:timers/promises";
import { PG } from "../../infrastructure/postgres.ts";
import { utcTimestampSql } from "../../utils/sql-dates.ts";

/**
 * Backfill of movies.rank (expand step 2 of the board ordering, migration 1797232821405).
 *
 * Every movie without a rank gets 1..N inside its status column, newest first
 * (created_at DESC, id DESC) — the order the board shows before anyone drags a card.
 * One keyset walk over the existing (created_at, id) index for all statuses at once; the
 * per-status counters live here, not in SQL.
 *
 * Precondition: every process that writes `movies` already runs the dual-write code
 * (new / re-statused cards get a negative "top" rank). A NULL row written by old code behind
 * the cursor would be numbered max+1 on a later run → bottom of its column instead of top.
 *
 * Safe to re-run / resume: the UPDATE only fills `rank IS NULL` rows whose status is still
 * the one read; numbering continues from the largest positive rank per status.
 *
 * `version` is NOT bumped (owner decision, 2026-12-14): an exception to "every write bumps
 * version". rank is not part of any API representation yet, so the ETag stays honest; a bump
 * would turn every open editor's save into a false 412. No cache invalidation either: no
 * cached page contains rank. Board moves (later step) are normal PATCHes and do bump it.
 *
 * LAB: simplified — production would also throttle on replica lag (pg_stat_replication)
 * instead of a fixed pause, and record progress to resume without re-reading done rows.
 */

export interface RankBackfillOptions {
  batchSize: number;
  /** Pause between batches: bounds WAL rate / replica lag. */
  pauseMs: number;
  dryRun: boolean;
  /** Retries of one batch after a lock timeout (55P03); default 3. */
  maxLockRetries?: number;
  /** Called every `progressEvery` batches (default 50) and at the end. */
  onProgress?: (progress: RankBackfillProgress) => void;
  progressEvery?: number;
}

export interface RankBackfillProgress {
  batches: number;
  /** Rows read by the walk (ranked rows included). */
  scanned: number;
  /** Rows that got a rank in this run. */
  updated: number;
  /** Unranked rows the guard skipped (dual write or a status change won the race). */
  skipped: number;
  elapsedMs: number;
}

export interface RankBackfillResult extends RankBackfillProgress {
  /** Largest positive rank per status at start: 0 on a first run, > 0 when resuming. */
  startOffsets: Record<string, number>;
  /** Rows still without a rank per status after the run (expected: none). */
  remainingNull: Record<string, number>;
}

interface BatchRow {
  id: string;
  status: string;
  unranked: boolean;
  cursor_created_at: string;
}

const LOCK_TIMEOUT_SQLSTATE = "55P03";
const BATCH_LOCK_TIMEOUT = "2s";

export async function backfillMovieRanks(
  options: RankBackfillOptions,
): Promise<RankBackfillResult> {
  const started = Date.now();
  const progress: RankBackfillProgress = {
    batches: 0,
    scanned: 0,
    updated: 0,
    skipped: 0,
    elapsedMs: 0,
  };

  if (options.dryRun) {
    return {
      ...progress,
      startOffsets: await positiveRankOffsets(),
      remainingNull: await countUnranked(),
    };
  }

  const startOffsets = await positiveRankOffsets();
  const offsets = new Map(Object.entries(startOffsets));
  const progressEvery = options.progressEvery ?? 50;
  let cursor: { createdAt: string; id: string } | null = null;

  for (;;) {
    const batch = await readBatch(cursor, options.batchSize);
    const last = batch.at(-1);
    if (last === undefined) break;

    const ids: string[] = [];
    const statuses: string[] = [];
    const ranks: string[] = [];
    for (const row of batch) {
      if (!row.unranked) continue;
      const next = (offsets.get(row.status) ?? 0) + 1;
      offsets.set(row.status, next);
      ids.push(row.id);
      statuses.push(row.status);
      ranks.push(String(next));
    }

    if (ids.length > 0) {
      const written = await withLockRetry(
        () => writeRanks(ids, statuses, ranks),
        options.maxLockRetries ?? 3,
      );
      progress.updated += written;
      progress.skipped += ids.length - written;
    }

    progress.batches++;
    progress.scanned += batch.length;
    cursor = { createdAt: last.cursor_created_at, id: last.id };

    if (progress.batches % progressEvery === 0) {
      options.onProgress?.({ ...progress, elapsedMs: Date.now() - started });
    }
    if (batch.length < options.batchSize) break;
    if (options.pauseMs > 0) await sleep(options.pauseMs);
  }

  progress.elapsedMs = Date.now() - started;
  options.onProgress?.({ ...progress });
  return { ...progress, startOffsets, remainingNull: await countUnranked() };
}

/** Primary: the walk must see the dual-write ranks committed a moment ago. */
async function readBatch(
  cursor: { createdAt: string; id: string } | null,
  limit: number,
): Promise<BatchRow[]> {
  const columns = `id, status, rank IS NULL AS unranked, ${utcTimestampSql("created_at")} AS cursor_created_at`;
  const result =
    cursor === null
      ? await PG.writeQuery<BatchRow>(
          `SELECT ${columns} FROM movies ORDER BY created_at DESC, id DESC LIMIT $1`,
          [limit],
        )
      : await PG.writeQuery<BatchRow>(
          `SELECT ${columns} FROM movies
           WHERE (created_at, id) < ($1::timestamptz, $2::uuid)
           ORDER BY created_at DESC, id DESC
           LIMIT $3`,
          [cursor.createdAt, cursor.id, limit],
        );
  return result.rows;
}

/** One short transaction per batch; returns the number of rows actually written. */
async function writeRanks(ids: string[], statuses: string[], ranks: string[]): Promise<number> {
  return PG.transaction(async (client) => {
    // Longer than the API's 500 ms: a batch may wait for a PATCH; a PATCH waiting for this
    // batch still gives up after its own lock_timeout (→ 503 RESOURCE_LOCKED, retryable).
    await client.query(`SET LOCAL lock_timeout = '${BATCH_LOCK_TIMEOUT}'`);
    const result = await client.query(
      `
        UPDATE movies AS m
        SET rank = u.rank
        FROM unnest($1::uuid[], $2::text[], $3::numeric[]) AS u(id, status, rank)
        WHERE m.id = u.id
          AND m.rank IS NULL      -- a dual write that got here first wins
          AND m.status = u.status -- status changed since the read → its rank is not ours
      `,
      [ids, statuses, ranks],
    );
    return result.rowCount ?? 0;
  });
}

/** Retry a batch only on lock timeout: the guarded UPDATE is idempotent. Bounded, with jitter. */
async function withLockRetry<T>(work: () => Promise<T>, maxRetries: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error: unknown) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== LOCK_TIMEOUT_SQLSTATE || attempt >= maxRetries) throw error;
      const base = Math.min(200 * 2 ** attempt, 2000);
      await sleep(Math.round(base * (0.8 + 0.4 * Math.random())));
    }
  }
}

/** Resume point: one seq scan (no (status, rank) index yet). Ceil: a fractional max can't occur before board moves exist, but never reuse a rank. */
async function positiveRankOffsets(): Promise<Record<string, number>> {
  const { rows } = await PG.writeQuery<{ status: string; max_rank: string }>(
    `SELECT status, ceil(max(rank))::text AS max_rank
     FROM movies WHERE rank > 0 GROUP BY status`,
  );
  return Object.fromEntries(rows.map((row) => [row.status, Number(row.max_rank)]));
}

async function countUnranked(): Promise<Record<string, number>> {
  const { rows } = await PG.writeQuery<{ status: string; count: string }>(
    `SELECT status, count(*)::text AS count FROM movies WHERE rank IS NULL GROUP BY status`,
  );
  return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
}
