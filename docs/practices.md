# Project practices

_Created 2026-12-14. How changes are rolled out in this repository: the order of steps and the
reasons behind it. Rules that the assistant must follow live in `CLAUDE.md`; how to start the
processes lives in `docs/running.md`. This file is the "why and in which order" for the owner._

## 1. Schema changes (PostgreSQL)

### 1.1 Expand → migrate data → contract

A change that the running app would not survive in one step is split so that **every step is
compatible with the app version running at that moment** (rolling deploys, kind: two API pods
of different versions at once).

| Step | What | Compatible with |
| --- | --- | --- |
| Expand | Add a nullable column / a `NOT VALID` CHECK / a new table | old and new code |
| Dual write | New code writes the new column; old rows stay as they are | old and new code |
| Backfill | Script fills old rows in batches | both |
| Index | `CREATE INDEX CONCURRENTLY` (TS migration) | both |
| Contract | `VALIDATE` → `SET NOT NULL`, drop old columns | new code only |
| Read | Code starts relying on the new column | — |

Examples in the repo: status/version NOT NULL (`1795116743325`, `1795116743326`), the ASC keyset
index swap (`1796821249070`, `1796821249071`), board rank (§3).

### 1.2 Locks: what each statement takes

| Statement | Lock on the table | Scans the table? |
| --- | --- | --- |
| `ADD COLUMN x type` (no default, or a constant/STABLE default) | ACCESS EXCLUSIVE, brief | no |
| `ADD CONSTRAINT … CHECK (…) NOT VALID` | ACCESS EXCLUSIVE, brief | no |
| `VALIDATE CONSTRAINT` | SHARE UPDATE EXCLUSIVE (reads/writes continue) | yes |
| `SET NOT NULL` with a VALID `CHECK (x IS NOT NULL)` | ACCESS EXCLUSIVE, brief | no (PG 12+) |
| `SET NOT NULL` without such a CHECK | ACCESS EXCLUSIVE **for the whole scan** | yes |
| `CREATE INDEX` | SHARE (blocks writes) for the whole build | yes |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCLUSIVE | yes, twice |

- A brief ACCESS EXCLUSIVE still **queues behind a long query, and every reader queues behind
  it**. `scripts/migrate.ts` sets `lock_timeout = 5s`: the migration fails instead of stalling
  the API. Rerun later.
- The runner wraps each migration in its own transaction and holds every lock until COMMIT. Never
  put `ADD … NOT VALID` and `VALIDATE` in the same migration: the ACCESS EXCLUSIVE from ADD would
  be held through VALIDATE's full scan. Two migrations, one after the other.
- In one `ALTER TABLE`, `DROP CONSTRAINT` runs before `SET NOT NULL`. Drop the helper CHECK in a
  separate statement, or `SET NOT NULL` loses its proof and scans under ACCESS EXCLUSIVE.

### 1.3 Migration files

- SQL by default; TS with `pgm.noTransaction()` only for `CREATE/DROP INDEX CONCURRENTLY`. Start
  with `DROP INDEX CONCURRENTLY IF EXISTS`: a failed concurrent build leaves an INVALID index, and
  `IF NOT EXISTS` would keep it. Check after: `SELECT indisvalid FROM pg_index WHERE indexrelid = '<name>'::regclass`.
- Never edit a migration that exists; add a new one. A hook blocks edits in `migrations/`: get
  the SQL reviewed **before** the file is written.
- Every Down migration says what has to be reverted in the code first and what data it loses.
- Apply one at a time when steps must be separated by something else (a backfill, an EXPLAIN):
  `npm run migrate:up -- 1`. Plain `migrate:up` applies **all** pending migrations.

### 1.4 Integration tests see every migration at once

`npm run test:integration` applies every migration in the repo to `movies_test` (globalSetup).
Tests of an intermediate state (e.g. "a row without rank") stop being possible the moment the
contract migration is committed. Order: run them **before** the contract files are written,
then delete them together with the transitional code in the contract commit.

### 1.5 Backfills

- Batches (default 1000) on an existing index, keyset (never OFFSET), each batch its own short
  transaction, a pause between batches (WAL rate, replica lag — watch the P3.6f alerts).
- Guarded UPDATE (`WHERE new_col IS NULL AND <what was read> = <still true>`): a concurrent app
  write wins, a rerun never writes twice → retries are safe; retry only lock timeouts, bounded.
- Resumable without saved state (derive the resume point from the data).
- `--dry-run` first; the script exits 1 if rows remain unfilled.
- Before and after: `SELECT n_tup_upd, n_tup_hot_upd, n_dead_tup, pg_size_pretty(pg_table_size('movies')) FROM pg_stat_user_tables WHERE relname = 'movies';`
  then `VACUUM (ANALYZE) movies`. A densely packed table (seed, fillfactor 100) gets non-HOT
  updates → about one dead tuple per updated row.
- Precondition: every writer already runs the dual-write code, otherwise rows written behind the
  cursor stay unfilled.
- Delete the one-off script in the contract commit (git keeps it).

### 1.6 `version` (ETag) and backfills

Every write that changes the API representation bumps `movies.version`. A backfill of a column
that no response contains does **not** (owner, 2026-12-14): a bump would make every open editor's
save a false 412 and invalidate caches for nothing.

## 2. Deploying changed code

- Host mode: restart `npm run dev` / `npm run worker` after pulling; `npm run migrate:up` first if
  there are new migrations.
- kind: bump `newTag` in `deploy/k8s/shared/kustomization.yaml`, build `movies:<tag>`,
  `kind load`, `deploy/k8s/deploy.sh` (runs the migration Job first). Same tag twice → nothing
  changes (found when `newTag` stayed `p13.8`). UI changes: rebuild `movies-web` too.
- Run host app or kind, not both: they share PostgreSQL and the broker (`docs/running.md`).
  This includes the API: every API process (incl. the kind canary) claims from
  `cache_invalidation_outbox`, so an older build next to a newer one steals its events
  (B7 drill, 2026-12-14: 21 of 60 board writes never reached any stream).

### 2.1 A new consumer side effect on a shared outbox (expand/contract for events)

Every process that runs an outbox handler claims rows with `SKIP LOCKED`; a row is processed
once, by whichever process polls first. When a release **adds** a side effect to a handler
(B1: `cache_invalidation_outbox` → also `XADD movies:board:events`), every row claimed by a pod
still on the old build is marked done **without** that side effect — silently, nothing retries
it. For the live board that means a change no open board shows until a full reload (resume by
`Last-Event-ID` cannot see an event that was never written).

Rule (owner decision 2026-12-14, option A):
1. **Expand:** ship the producer first and let it finish rolling out on every process that runs
   the handler (all API pods, canary included). Nothing reads the new side effect yet, so the
   skew window loses nothing that anyone relies on.
2. **Use:** only then ship / enable the consumer (UI, endpoint) that depends on it.
3. Contract (removing a side effect) is the mirror: stop relying on it first, then remove it.

The window exists only for the release that introduces the side effect; later releases all
have it. Alternatives rejected: a separate outbox (or event type) per side effect, so old code
cannot claim new rows (a table/migration for a one-time window); new pods sending `reset` to
every stream on start (a reload storm on every deploy).
LAB: the live board was introduced in one release (B1–B5 together); in kind the canary
(`deploy/k8s/canary/`, still `p9.5`) must be bumped too, or scaled to 0, before relying on it.

## 3. Rollout in progress: board rank (manual card order)

Design: `movies.rank numeric` (unconstrained, fractional: a card dropped between two others gets
the midpoint, computed by the server from `aboveId`/`belowId`); ranks ascend from the top of a
status column; "top" without a position = `-extract(epoch FROM clock_timestamp())`.

| # | Step | Who | State |
| --- | --- | --- | --- |
| 1 | Migration `1797232821405_movies_rank.sql` (nullable column, `movies_rank_finite` NOT VALID) | assistant | merged (PR #24) |
| 2 | Dual write in `movies.repository.ts` (INSERT → top; status change → top of the new column) | assistant | merged (PR #24) |
| 3 | Backfill `scripts/backfill-movie-rank.ts` (+ `src/modules/movies/rank-backfill.ts`) | assistant | merged (PR #24); deleted with step 5 (in git history) |
| 4 | Migration `1797233377065_movies_status_rank_id_idx.ts` (CONCURRENTLY) | assistant | merged (PR #24) |
| — | Integration tests of steps 1–3 | owner | passed 2026-12-14 (after the PATCH 42P08 fix, PR #26) |
| — | App DB: deploy dual write → `migrate:up -- 1` (step 1) → backfill → `migrate:up -- 1` (step 4) | owner | done 2026-12-14: 1 000 009 rows ranked (draft 210 234, published 699 894, archived 89 881), 0 NULL; index `indisvalid = true` |
| 5 | Contract: `1797237973392` (5a default + `movies_rank_not_null` NOT VALID), `1797237973393` (5b VALIDATE + SET NOT NULL + drop the CHECK); backfill script and transitional tests deleted | assistant | done 2026-12-14 (int tests + app DB: owner) |
| 6 | API: board read (`GET /v1/movies?status=&sort=rank`, cache prefix `movies:v2:board:` → `movies:v3:board:` since live board B3 (items gained `rank`), label `movies_board`) + move (`position: {aboveId, belowId}` in PATCH; one neighbour = directly next to it, the other side read from the DB; 409 `POSITION_CONFLICT`, metric `movies_rank_scale`); int tests `src/routes/movies-board.int.test.ts` | assistant | merged (PR #24); int/route tests open (owner) |
| 7 | UI board: `/movies?view=board` (`web/src/app/features/movies/movie-board.*`, CDK drag-drop, "Move…" select for keyboard, one move at a time, reload on 409/412) | assistant | merged (PR #24); `ng test` green in CI; e2e / browser open (owner) |

Owner commands, in order:

```
npm run test:integration -- src/routes/movies.int.test.ts src/modules/movies/rank-backfill.int.test.ts
# app DB (dual-write code already running everywhere that writes movies):
# Pending before rank (as of 2026-12-14): 1797171495622 review_jobs reconciliation (P5.4b) —
# check first: SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1
npm run migrate:up -- 1                     # 1797171495622 (P5.4b), if still pending
npm run migrate:up -- 1                     # step 1: rank column
SERVICE_NAME=movies-cli node --env-file-if-exists=.env scripts/backfill-movie-rank.ts --dry-run
SERVICE_NAME=movies-cli node --env-file-if-exists=.env scripts/backfill-movie-rank.ts
npm run migrate:up -- 1                     # step 4: index (after the backfill on purpose)
# psql: SELECT indisvalid FROM pg_index WHERE indexrelid = 'movies_status_rank_id_idx'::regclass;
# (the backfill script was deleted with step 5; it is in git history before the contract commit)

# step 5, after the backfill (0 rows without a rank):
npm run test:integration -- src/routes/movies-board.int.test.ts src/routes/movies.int.test.ts
npm run migrate:up -- 1                     # 5a: DEFAULT + CHECK NOT VALID (catalog only)
npm run migrate:up -- 1                     # 5b: VALIDATE (scan, SHARE UPDATE EXCLUSIVE) + SET NOT NULL
# psql: \d movies  → rank numeric NOT NULL DEFAULT (- EXTRACT(epoch FROM clock_timestamp()))
```

EXPLAIN of a column page — alias the text rank: a bare `rank::text` column is named `rank`, and
`ORDER BY rank` then sorts the TEXT output column (`10` < `100` < `1000` < `10000` < `2`), not
the numeric column, and the index can't be used (the app aliases it `cursor_rank`):

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, status, version, rank::text AS cursor_rank FROM movies
WHERE status = 'draft' AND rank IS NOT NULL ORDER BY rank, id LIMIT 21;
```

Why the index comes after the backfill: an unindexed column lets the backfill's UPDATEs skip
index maintenance (and be HOT where a page has room). Why 5a only after the backfill: a NOT VALID
CHECK is enforced on every UPDATE of a row, so a same-status PATCH of a still-NULL row would fail
with 23514 → 500.
