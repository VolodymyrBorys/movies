# PostgreSQL — progress

_Started: 2026-11-19 · Roadmap: P0 step 9 (keyset plan), groundwork for P2/P3 · Code is the source of truth._

## Status

- ✅ Seed script `scripts/seed-movies.sql`: 1M synthetic movies, deterministic, idempotent, reversible.
- ✅ `EXPLAIN (ANALYZE, BUFFERS)` of the second-page keyset query on 1M rows: index scan with
  the row comparison as `Index Cond`, no `Sort`, 5 buffers (P0 step 9 done).
- ⏳ Findings to investigate in P3: half-empty `movies_created_at_id_idx`, `n_distinct` underestimate.

Local setup: PostgreSQL on the host (`brew services`), app DB `nebula` (primary only — the app
does not use the local replica, `PG_REPLICA_*` unset; see Drill log in `observability.md`).
`shared_buffers` not checked; the plans below suggest it is smaller than the 335 MB heap.

## Seed data (`scripts/seed-movies.sql`)

```bash
psql -d <db> -v rows=1000000 -f scripts/seed-movies.sql   # rows defaults to 1000000
```

psql, not pgAdmin (`VACUUM` cannot run in the transaction pgAdmin wraps a script in).
Design and rollback command: header of the script.

| Property | Why |
|---|---|
| `created_at` over 3 years, skewed to recent, microseconds | growing table; exercises cursor precision |
| every 50th row in a "bulk import" batch (1000 timestamps × ~20 rows, from 50k rows up) | `created_at` ties → keyset tie-break on `id` at page edges |
| inserted `ORDER BY created_at` | physical order follows time like an organic table (`correlation` ≈ 1) — affects index-scan costing |
| 1% `status`/`version` NULL | legacy rows the schema allows (P3 tightening) |
| ids `md5('movies-seed:' ‖ n)::uuid`, `setseed` | deterministic, `ON CONFLICT DO NOTHING` re-runs, exact rollback |
| outbox row in the same transaction | list cache invalidated by the worker, Redis untouched by hand |
| `VACUUM (ANALYZE)` at the end | fresh stats + visibility map; results don't depend on autovacuum timing |

Runs (owner, 2026-11-19, PostgreSQL on the host):

| DB | rows | INSERT | heap | `movies_created_at_id_idx` | `movies_pkey` | `created_at` correlation |
|---|---|---|---|---|---|---|
| `movies_test` | 10 000 | 130 ms | 3416 kB | 728 kB | 408 kB | 0.998 |
| `nebula` | 1 000 000 (+1 existing) | 11.7 s | 335 MB | 69 MB | 37 MB | 0.99998 |

~350 B per heap row. `id` correlation ≈ 0 (random-like uuids).

## Keyset vs OFFSET (1M rows, `sort=desc`, `limit=20` → `LIMIT 21`)

Second page — cursor = 20th row (`2026-11-19 01:59:59.973099+02`, `dc6d1027-…`), same SQL as
`movies.repository.ts` with literals:

```
Limit  (cost=0.42..3.73 rows=21 width=69) (actual time=0.035..0.075 rows=21 loops=1)
  Buffers: shared hit=5
  ->  Index Scan using movies_created_at_id_idx on movies  (cost=0.42..157122.87 rows=999583 width=69) (actual time=0.032..0.061 rows=21 loops=1)
        Index Cond: (ROW(created_at, id) < ROW('2026-11-19 01:59:59.973099+02'::timestamp with time zone, 'dc6d1027-0f34-043a-9ffc-3ea6ec310de6'::uuid))
        Buffers: shared hit=5
Planning Time: 0.325 ms
Execution Time: 0.114 ms
```

For comparison — `OFFSET 500000 LIMIT 21`, same order:

```
Limit  (cost=74844.35..74847.50 rows=21 width=37) (actual time=169.037..169.049 rows=21 loops=1)
  Buffers: shared hit=12758 read=25214 written=2
  ->  Index Scan using movies_created_at_id_idx on movies  (cost=0.42..149626.01 rows=999584 width=37) (actual time=0.113..156.413 rows=500021 loops=1)
        Buffers: shared hit=12758 read=25214 written=2
Execution Time: 169.079 ms
```

| | keyset, page 2 | OFFSET 500000 |
|---|---|---|
| rows read | 21 | 500 021 |
| buffers | 5 | ~38 000 (~300 MB) |
| time, cold → warm | 9.6 ms → **0.11 ms** | 575 ms → **169 ms** |

What it shows:

- Row comparison `(created_at, id) < (…)` is an **`Index Cond`** (not a `Filter`), and the
  index order matches `ORDER BY` → no `Sort`, the scan stops after 21 rows. Cost does not
  grow with page depth.
- `OFFSET` has no skip: all 500 000 preceding rows are fetched from the heap and discarded;
  buffers and time grow linearly with depth.
- Cold keyset run: 9.5 ms of 9.6 ms was waiting for 2 uncached pages (`read=2`); CPU part ~0.1 ms.
  Buffers are the cache-independent measure.
- `Index Scan`, not `Index Only Scan`: the query needs `status`/`version`.
- First `OFFSET` run had `written=2484`: the backend flushed dirty buffers left by the seed to
  free space; second run `written=2` (hypothesis confirmed: a read query can write). Second
  run still `read=25214` while time dropped 575 → 169 ms → pages came from the OS page cache,
  i.e. `shared_buffers` < working set (hypothesis, not checked).
- `rows=999583` on the Index Scan node is the estimate without `LIMIT`; the `Limit` cost
  (3.73) already accounts for stopping early.

## Findings for P3

1. **`movies_created_at_id_idx` is ~52% full.** 1M × ~36 B (8 timestamptz + 16 uuid + 8 tuple
   header + 4 line pointer) ≈ 36 MB minimum vs 69 MB actual (10k rows: 728 kB vs ~360 kB).
   New rows have the newest `created_at` = the **leftmost** leaf of a `DESC` index; page
   splits there leave half-empty pages (the 90% "rightmost split" fill applies only to the
   right edge — hypothesis about the mechanism). Production inserts follow the same pattern,
   so this is realistic. Experiments: an `ASC` index (backward scan serves `DESC` order),
   `REINDEX`, `pgstattuple`/`pgstatindex` for `avg_leaf_density`; compare size and buffers.
   `movies_pkey` (random uuids): 37 MB vs ~28 MB minimum, ~76%.
2. **`n_distinct` for `created_at` underestimated:** ANALYZE −0.74 (~74% distinct) vs actual
   981 001 / 1 000 001 (98.1%). Sample-based estimate (default statistics target 100 →
   30 000 sampled rows). Irrelevant for the keyset query; matters for `GROUP BY`/joins on
   `created_at`. Experiment: `ALTER TABLE movies ALTER COLUMN created_at SET STATISTICS 1000`,
   `ANALYZE`, compare.
3. `shared_buffers` vs working set: check the setting; relevant for P2 load numbers.
   **Checked 2026-12-09 (P3.1a):** `shared_buffers` = 16384 × 8 kB = **128 MB** (default) vs the
   335 MB `movies` heap → the heap does not fit; analysed in P3.3.

## P3.1 Outbox health and retention

### P3.1a — current state of `nebula` (owner run 2026-12-09, PostgreSQL 17.12 Homebrew)

Script `scripts/p3-outbox-health.sql` (read-only), output `docs/perf/runs/p3-1a-outbox-health.txt`.

| | `cache_invalidation_outbox` | `message_outbox` |
| --- | --- | --- |
| pending / done / dead-lettered | 0 / 17 / 0 | 0 / 99 / 0 |
| done older than 7 days (retention would delete) | 12 | 7 |
| total size | 48 kB | 128 kB |
| `n_dead_tup` | 8 | 51 |
| autovacuum runs | 0 (`reltuples = -1`: never vacuumed/analyzed) | 1 (2026-12-03) |
| HOT updates / updates | 12 / 24 | 87 / 226 |
| deletes | 0 | 0 |

Reading:

1. **Volume is negligible** — retention is justified by unbounded growth (no row is ever deleted), not by the current size. Its effect must be shown on synthetic data (P3.1b/c), not on `nebula`.
2. **The Sort is already there** (prediction "no Sort on a tiny backlog" was wrong): cache-invalidation claim = `Index Scan using cache_invalidation_outbox_pending_idx` → `Sort Key: id` → `LockRows` → `Limit`. The Sort must consume **every** eligible pending row before `LIMIT 25` → cost grows with the backlog. The relay (`ORDER BY available_at, id`) has no Sort: `Limit` stops the index scan early. Size of the effect: P3.1b.
3. **HOT ratio ≈ 50% (hypothesis about the mechanism):** the claim updates `locked_by`/`locked_until`/`attempts` (not indexed) → HOT; marking done changes `processed_at`, a column of the partial index **predicate** — predicate columns count as indexed → not HOT. 12 claims + 12 completions = 12 HOT of 24.
4. **Autovacuum never triggers on tiny tables:** dead-tuple threshold 50 + 0.2 × rows, insert threshold 1000 + 0.2 × rows (PG 13+). Harmless at this size; relevant for retention (a batched `DELETE` creates dead tuples that autovacuum must clean — measure in P3.1c).
5. **Anomaly:** `count(*)` = 17 but `n_tup_ins` = 12 for `cache_invalidation_outbox` → statistics counted since a reset (hypothesis: unclean server stop — since PG 15 cumulative stats survive only a clean shutdown). Not checked.
6. Index usage: `cache_invalidation_outbox_pending_idx` 756 688 scans, `message_outbox_pending_idx` 414 511 — the pollers; `message_outbox_message_id_key` 0 scans (unique constraint only).

### P3.1b — claim cost on a synthetic backlog (owner run 2026-12-09)

`scripts/p3-claim-backlog.sql` on `movies_test` (guard: database name must end with `_test`): one transaction, 200k done + 100k pending rows (`available_at` random within the last hour), `ANALYZE`, `EXPLAIN (ANALYZE, BUFFERS)` of A = `ORDER BY id` (old code) vs B = `ORDER BY available_at, id`, `ROLLBACK`. Output `docs/perf/runs/p3-1b-claim-backlog.txt`. Sizes in the transaction: heap 42 MB, pending index 4232 kB, pkey 6600 kB.

| | Plan | Rows removed by filter | Buffers | Execution |
| --- | --- | --- | --- | --- |
| A `ORDER BY id` | `Index Scan using cache_invalidation_outbox_pkey` + Filter → LockRows → Limit (no Sort) | **200 000** | 4211 hit | **18.8 ms** |
| B `ORDER BY available_at, id` | `Index Scan using cache_invalidation_outbox_pending_idx`, `Index Cond: available_at <= now()` → Limit | 0 | 53 hit | **0.035 ms** |

All buffers were `hit` (warm cache) → the ×80 in buffers / ×540 in time is CPU + page visits, not disk; cold it would be worse for A.

**Prediction wrong in mechanism, right in direction.** With 100k pending rows the planner abandoned "partial index + Sort" (seen on the tiny `nebula` table) for a walk of the **pkey** in id order, filtering every row: it avoids the Sort and expects `LIMIT 25` to stop after ~75 rows, assuming pending rows are spread evenly over ids (estimated cost 4.71). They are not: done rows are always the **old, low ids**, pending rows the newest — so the walk crossed all 200 000 done rows first. Classic `LIMIT` + filter misestimate under correlation between the order column and the filter. In production the cost of A grows with the **whole history** of the table (every done row ever written, until retention + vacuum remove them), not with the backlog. B touches only due pending entries.

**Fix applied (2026-12-09):** `src/workers/cache-invalidation.ts` claim → `ORDER BY available_at, id` (relay already used it). Semantics: the longest-due event first instead of the lowest id; for cache invalidation order does not matter (every event bumps the same version key, the handler is idempotent). Regression test `cache-invalidation.int.test.ts` → "claims the longest-due events first" (26 events, the highest id due 1 h earlier must be in the first batch of 25 — fails with `ORDER BY id`). **Integration tests passed (owner, 2026-12-09, all green).** Unit: `npx tsc -p .` OK; `npm test` 903 passed, 132 failed = route tests with `listen EPERM` (sandbox, known).

### P3.1c — retention batch: is a new index needed? (owner run 2026-12-09)

`scripts/p3-retention-plan.sql` on `movies_test` (two transactions + ROLLBACK, each DELETE inside a savepoint), output `docs/perf/runs/p3-1c-retention-plan.txt`. One batch = `DELETE … WHERE id IN (SELECT id … WHERE processed_at < now() - 7 days [ORDER BY …] LIMIT 1000 FOR UPDATE SKIP LOCKED)`. All buffers `hit`.

| Scenario | V1 `ORDER BY id` | V2 no `ORDER BY` | V3 `ORDER BY processed_at` + partial index |
| --- | --- | --- | --- |
| **A** backlog: 200k old done + 100k recent + 50 dead + 1k pending (heap 43 MB) | pkey walk, 50 removed by filter, **2.0 ms**, 6025 buffers | seq scan from heap start, **1.6 ms**, 6021 | probe index, **1.5 ms**, 6025 |
| **B** steady state: nothing older than 7 days (101 050 rows) | seq scan + Sort (planner switched), **21.1 ms**, 7310 buffers | seq scan, **20.4 ms**, 7310 | **0.034 ms**, 2 buffers |

Partial index on `processed_at`: 6600 kB for 300k done rows (~22 B/row).

Reading:

1. **Deleting a backlog is cheap with or without the index** (~1.5–2 ms per 1000 rows; ~5000 of the 6000 buffers are the delete itself: pkey lookups + heap). The index does not help there.
2. **The index matters only for the "nothing to delete" check:** without it the last batch of every run reads the whole retention window (here 101k rows, 21 ms); with it, 2 pages. The no-index cost grows linearly with the **7-day volume**, not with history (history is what retention removes).
3. **V2 is fast in A only because of the physical insert order.** After retention + vacuum, freed space at the start of the heap is reused by new inserts → a seq scan would meet recent rows first (hypothesis, not measured). V1's pkey order does not depend on physical placement → V1 if no index.
4. Current volume (P3.1a): dozens of events per week. 21 ms per 100k rows → ~100 ms at ~500k rows/week, once per run (every 10 min).


**Decision (owner, 2026-12-09): no new index, V1.** Implemented: `src/workers/outbox-retention.ts` (one run over both tables: `DELETE … WHERE id IN (SELECT id … WHERE <done> < now() - make_interval(days => 7) ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED)`, repeat while batches are full, 30 s budget per table, 50 ms pause between batches, never throws) + `outbox-retention-runner.ts` (worker process: first run at start, then every 10 min; stopped in the graceful shutdown with the relay). Metrics: `outbox_retention_deleted_total{table}`, `outbox_retention_runs_total{table,outcome}` (`completed|budget_exhausted|stopped|error`, pre-created at 0), `outbox_retention_duration_seconds{table}` — the signal for adding the partial index (≈ 100 ms per run ≈ 500k done rows per week). Under concurrent runs `completed` means "last batch was short": rows locked by the other run are left to it. Tests: unit `outbox-retention.test.ts` (4: loop, error per table, stop, pre-created series), integration `outbox-retention.int.test.ts` (4: which rows go/stay in both tables, batching, time budget, two concurrent runs = 40 deleted / counted once) — **integration passed (owner, 2026-12-09)**. Not yet measured: dead tuples + autovacuum after a large retention run (P3.1c proof step 3).

### P3.1c step 3 — what a large retention run leaves behind (owner run 2026-12-09)

`scripts/p3-retention-vacuum.sql` (movies_test, **commits**; 3 steps), output `docs/perf/runs/p3-1c-vacuum.txt`. 200k old done (blocks 0–2857) + 50k recent done (blocks 2857–3626), manual `VACUUM` baseline, then the retention DELETE (batches of 1000, one COMMIT each).

| Moment | heap | blocks | `n_dead_tup` | last autovacuum | rows by block |
| --- | --- | --- | --- | --- | --- |
| baseline | 28 MB | 3627 | 0 | — | old 0–2857, recent 2857–3626 |
| after delete (200 batches, **350 ms**) | 28 MB | 3627 | **200 000** | — | recent 2857–3626 |
| +2 min | 28 MB | 3627 | **0** | 14:34:51 (**31 s** after the delete) | recent 2857–3626 |
| +100k new rows | **28 MB** | **3627** | 0 | — | **new 0–1428**, recent 2857–3626 |

All predictions confirmed:

1. **Delete cost:** 1.75 ms per batch of 1000 on average — same as the single-batch plan (P3.1c).
2. **Dead tuples → autovacuum without tuning:** 200k dead > threshold 50 + 0.2 × 250k ≈ 50k; the next autovacuum wake-up (naptime 60 s) cleaned them 31 s later.
3. **The heap does not shrink** (3627 blocks throughout): VACUUM returns space to the OS only by truncating **empty pages at the end** of the file; the freed pages are at the start (old rows), the live tail (recent rows) blocks truncation. The space stays in the file, recorded in the free space map.
4. **New rows reuse the freed space at the start of the heap** (blocks 0–1428), no growth — confirms the P3.1c hypothesis: after the first retention + vacuum, physical order ≠ age, so a retention batch without `ORDER BY id` (V2, seq scan) would meet new rows first. `ORDER BY id` stays correct.
5. Steady state: the table settles at the size of the retention window (+ free space between vacuums) instead of growing forever. `VACUUM FULL` / `pg_repack` would shrink it but are not needed (ACCESS EXCLUSIVE lock for `VACUUM FULL`).

Side note: `n_live_tup` read 500 000 at the baseline for 250 000 rows (then 300 000 after the delete, 50 000 after autovacuum). Hypothesis: the manual VACUUM reported 250k live, then this backend's insert counters (+250k) were flushed by `pg_stat_force_next_flush()` on top of it. `n_live_tup` is an estimate; autovacuum reset it to the true value.

**P3.1 done.** Retention implemented and proven: claim in index order (P3.1b), retention batch plan (P3.1c), dead tuples / autovacuum / space reuse (step 3). `CREATE INDEX CONCURRENTLY` (P3.2) moves to P3.3 — the retention index turned out not to be needed.
