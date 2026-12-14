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

## P3.3 Index bloat, statistics, memory

### P3.3a — physical state of `nebula` (owner run 2026-12-09)

`scripts/p3-index-bloat.sql` (`CREATE EXTENSION pgstattuple` 1.5 in `nebula`, rest read-only), output `docs/perf/runs/p3-3a-index-bloat.txt`.

| | size | leaf pages | `avg_leaf_density` | `leaf_fragmentation` |
| --- | --- | --- | --- | --- |
| `movies_created_at_id_idx` (`created_at DESC, id DESC`) | 69 MB | 8849 | **50.68%** | **99.98%** |
| `movies_pkey` (`id`, random uuids) | 37 MB | 4770 | 73.09% | 49.92% |
| heap `movies` | 338 MB | — | tuples 97.9%, dead 0, free 1.7% | — |

Reading:

1. **Finding 1 confirmed: the DESC index is half empty.** The seed inserted `ORDER BY created_at` → every new key is the smallest in `DESC` order → always the leftmost leaf. nbtree packs a split ~90/10 only for the **rightmost** page (ascending inserts); any other page splits around the middle → every leaf left behind is ~50% full and never filled again (no inserts land there). Organic production inserts (new movie = newest `created_at`) have the same pattern.
2. **`leaf_fragmentation` 99.98%:** almost every leaf's logical right sibling sits at a **lower** block number. A split keeps the left half in the old page and moves the right half to a new page at the end of the file; with inserts always at the left edge the logical order of leaves runs backwards through the file. A forward index scan (our `DESC` keyset reads) reads the file backwards — no OS read-ahead on a cold cache (hypothesis about the effect, not measured).
3. **pkey 73% / 50% fragmentation** = the expected steady state of random inserts (~ln 2 ≈ 69–75%).
4. **Finding 2 confirmed:** `n_distinct(created_at)` = −0.745 (74.5% distinct) vs actual 981 007 / 1 000 007 = 98.1%. `correlation` created_at 0.99998 (heap in time order), id −0.007 (random).
5. **Finding 3:** `shared_buffers` 128 MB vs heap 338 MB + indexes 106 MB; `effective_cache_size` 4 GB (planner assumes OS cache), `work_mem` 4 MB.

### P3.3b — key order vs insert order (owner run 2026-12-09)

`scripts/p3-index-order.sql` on `movies_test` (one transaction + ROLLBACK; `pgstattuple` created there, owner approval), output `docs/perf/runs/p3-3b-index-order.txt`. Two tables, 1M rows inserted oldest first into an existing index: `(created_at DESC, id DESC)` vs `(created_at, id)`.

| State | DESC index | ASC index |
| --- | --- | --- |
| after 1M organic inserts | 69.5 MB, 8850 leaves, **50.19%**, fragmentation 99.98% | **38.6 MB**, 4926 leaves, **89.94%**, fragmentation 0 |
| DESC after `REINDEX` | 38.6 MB, 4927 leaves, 89.92%, 0 | — |
| +100k newer rows | 45.6 MB, +885 leaves, **83.87%**, 15.23% | 42.5 MB, +493 leaves, **89.94%**, 0 |

Queries (`ORDER BY created_at DESC, id DESC`; the ASC index is used as `Index Only Scan Backward`, heap fetches for every row because the visibility map is not set inside the transaction):

| | DESC | ASC |
| --- | --- | --- |
| first page, `LIMIT 21` | 5 buffers | 5 buffers |
| deep page (`(created_at, id) < mid`) | 5 | 6 |
| 10k rows | 546 buffers | 507 buffers |

Reading:

1. **Every prediction held.** DESC + time-ordered inserts reproduces `nebula` exactly (50% / 99.98%); ASC stays ~90% because inserts land on the rightmost page (90/10 split).
2. **`REINDEX` cures DESC only temporarily:** +10% newer rows → 83.87% and growing fragmentation; it converges back to ~50% as the table grows. ASC removes the cause.
3. **Query effect at warm cache is small:** 10k rows = 39 extra buffers (≈ 88 vs 49 leaf pages); the heap dominates. Single keyset pages are identical. The win is **size**: −31 MB of index per 1M rows, i.e. a quarter of `shared_buffers` (128 MB) at our size.
4. **Fragmentation is not a reason for ASC:** a backward scan of the ASC index also walks leaves from high to low block numbers — both variants read the file backwards for `DESC` order. (Correction of the P3.3a hypothesis about read-ahead: it would affect both equally.)
5. Timings (3.0 vs 1.7 ms for 10k rows) are not comparable: the DESC run read 541 pages from the OS and wrote 190 dirty buffers (eviction after the 2 × 1M inserts with 128 MB `shared_buffers`).

### P3.2 via P3.3 — `CREATE INDEX CONCURRENTLY` under insert load (owner run 2026-12-09)

Migration `1796821249070_movies_created_at_id_asc_idx.ts` (expand, `noTransaction()`, TS exception approved by the owner) applied with `npm run migrate:up -- 1` on `nebula` while `pgbench` inserted into `movies` (`scripts/p3-cic-insert.pgbench`, 4 clients, `-R 200`, 90 s). Outputs `docs/perf/runs/p3-3c-cic-*.txt`; `amcheck` created in `nebula` (owner approval).

- **pgbench: 17 803 inserts, 0 failed, 197.9 tps** (target 200); latency avg 2.99 ms, stddev 2.95 ms; schedule lag avg 1.4 ms, **max 28 ms** → inserts were never blocked for longer than 28 ms during the build. (Per-5-s progress went to stderr and was not captured.)
- **New index valid and complete:** `indisvalid = t`; `bt_index_check(heapallindexed => true)` passed → every heap row, including the 17 803 inserted during the build (15:04:40–15:06:10), has its entry.
- **Size:** ASC 39 MB, 89.94%, fragmentation 0 vs DESC 71 MB (grew from 69 MB with the probe rows: +157 leaves for 17.8k rows ≈ 50% density), 50.67%, 99.98% — as predicted by P3.3b.
- **Planner switched without an app change:** keyset first page = `Index Scan Backward using movies_created_at_id_asc_idx`, 24 buffers, 0.019 ms.
- **Not captured:** lock monitor — `\watch 0.5` was rejected by psql under the uk_UA locale (decimal comma); fixed to `\watch 1`, the lock view is collected during the contract step. Migration duration not recorded.

**Contract (owner run 2026-12-09):** `1796821249071_drop_movies_created_at_id_desc_idx.ts` (`DROP INDEX CONCURRENTLY`) under the same pgbench load (60 s): **12 001 inserts, 0 failed, 200.0 tps**, every 5-s interval 193–207 tps, latency 2.5–3.5 ms, schedule lag max 42.6 ms. Lock monitor (`\watch 1`, 137 snapshots 15:09:26–15:11:42): **`lock_waiters` = 0 in every snapshot**; the migration's lock was never caught (the drop finished between two 1-s samples), pgbench's `RowExclusiveLock` seen 3 times. Probe rows (17 803 + 12 001 = 29 804 expected) deleted by `scripts/p3-cic-cleanup.sql` — the DELETE count was not captured. Final state: `movies_pkey` 38 MB + `movies_created_at_id_asc_idx` 40 MB (was 69 MB DESC); keyset plan `Index Scan Backward using movies_created_at_id_asc_idx`.

**Result of P3.2/P3.3a–b:** −29 MB of index (−27% of all `movies` index bytes) that stays dense under time-ordered inserts, swapped online in two migrations with no blocked write. `scripts/seed-movies.sql` report query updated to the new index name. Frozen copy `eval/corpus/postgres.md` (RAG eval) still names the old index — by design, not edited.

### P3.3c — statistics and memory (owner run 2026-12-09)

`scripts/p3-stats-memory.sql` (part A in a transaction + ROLLBACK; `pg_buffercache` created in `nebula`, owner approval), output `docs/perf/runs/p3-3e-stats-memory.txt`.

**A. `n_distinct(created_at)`** (actual 981 007 / 1 000 007 = 0.981):

| | n_distinct | `GROUP BY created_at` estimate | `WHERE created_at = …` estimate | keyset plan |
| --- | --- | --- | --- | --- |
| target 100, three ANALYZE runs | −0.729 / −0.738 / −0.714 | 713 697 groups | 1 row | unchanged |
| target 1000 (300k sample) | −0.939 | 939 128 groups | 1 row | unchanged |

- Sampling noise is visible run to run (±1.2 pp); a 10× sample moves the estimate from ~73% to ~94% of distinct — still below 98%: the sample-based estimator underestimates near-unique columns with a few ties (hypothesis about the estimator, not checked in source).
- **No plan changed:** `GROUP BY` is a `GroupAggregate` over the already sorted index in both cases (no hash table whose size would depend on the estimate); equality stays 1 row; the keyset query does not use `n_distinct`. Decision: **no `SET STATISTICS`** — Finding 2 is real but harmless for this app. ROLLBACK restored the default target (verified).

**B. `shared_buffers` (128 MB) vs data (424 MB in the DB: heap 338, indexes 40 + 38):**

- `pg_buffercache`: all 16 384 buffers in use; `movies` heap 110 MB (32.6% of it), `movies_created_at_id_asc_idx` 14 MB (35.3%), `movies_pkey` not among the top 10 (< 13 buffers) at that moment; 1003 dirty heap buffers.
- Lifetime hit ratio (`stats_reset` NULL = never reset): `movies` heap **68.3%** (1.72M blocks read from outside shared_buffers), `movies_pkey` 99.7%, new ASC index 67.7%. A "read" here is not necessarily disk: macOS page cache serves it (`effective_cache_size` = 4 GB is the planner's assumption of that cache).
- B3 (same range twice): both runs all hits (18 021 / 18 023) — the "cold" run was already warm; the cold/warm comparison did not happen (prediction wrong: the range had been cached by earlier statements).
- **Unexpected:** that index-only scan over 320k rows did **154 890 heap fetches** — about half of the pages in the newest part of the table are not all-visible in the visibility map, so the index-only scan visits the heap anyway. Autovacuum has not been triggered for `movies` (thresholds: 50 + 0.2 × 1M dead, 1000 + 0.2 × 1M inserted). Not explained yet → P3.3d (VACUUM and the visibility map).

### P3.3d — VACUUM and the visibility map (owner run 2026-12-09)

`scripts/p3-vacuum-vm.sql` (one `VACUUM (VERBOSE) movies` on `nebula`), output `docs/perf/runs/p3-3f-vacuum-vm.txt`.

| | before VACUUM | after |
| --- | --- | --- |
| pages not all-visible (`pgstattuple_approx.scanned_percent`) | **47.69%** | 0% |
| `n_dead_tup` | 39 435 | 0 |
| same index-only scan (320k rows) | Heap Fetches **154 890**, 18 023 buffers, 57 ms | Heap Fetches **0**, **3 256 buffers (−82%)**, 23 ms |
| planner cost of that scan | 26 842 | 11 569 (it reads `relallvisible`) |

- **Why the map had decayed:** last vacuum of `movies` was the manual one after the seed (2026-11-19); **autovacuum never ran** (`autovacuum_count` 0). Since then 39 435 dead tuples on 20 303 pages (46.9% of the heap — the probe rows of P3.2 are only the tail; the rest are earlier writes spread over the table) cleared the all-visible bits. Thresholds at 1M rows: 200 051 dead tuples or 201 001 inserts — 20% of the table must change before autovacuum looks at it.
- **VACUUM cost:** 0.92 s, scanned **100%** of the 43 274 pages although 52% were all-visible (hypothesis: VACUUM skips only runs of ≥ 32 consecutive all-visible pages, and the dirty pages were scattered); removed 39 435 dead item identifiers, 145 index pages deleted in the ASC index; **192 MB of WAL** (25 320 full-page images — first change of each page after a checkpoint) — the replicas receive all of it.
- Prediction "~20% not all-visible" was wrong (47.7%); "heap fetches → 0, buffers → index only" held.
- **Effect on this app is small:** the list and GET queries select every column → a plain index scan visits the heap anyway; only index-only scans (counts, id-only reads) profit from the visibility map. Decision: **no per-table autovacuum tuning now**. Production lever if index-only scans or bloat matter: per-table `autovacuum_vacuum_scale_factor` / `autovacuum_vacuum_insert_scale_factor` (e.g. 0.02) so large tables are vacuumed after 2% change instead of 20%.

**`shared_buffers`:** machine RAM 16 GB (owner, `hw.memsize`) → 128 MB is 0.8% (common starting point ~25% of RAM for a dedicated server). The whole DB is 424 MB; the rest is served from the macOS page cache (double buffering). Hypothesis: raising `shared_buffers` to 1 GB would remove `blks_read` for this DB but change latency little, because those reads already come from RAM. Not measured (needs a PostgreSQL restart + k6 run; owner decision).

**P3.3 done** (except the optional `shared_buffers` experiment): DESC → ASC keyset index (−29 MB, online), `n_distinct` analysed (no change needed), buffer cache contents and hit ratios, visibility map + VACUUM.

## P3.4 Concurrency anomalies (integration tests, owner run 2026-12-09: all passed)

`src/infrastructure/postgres-concurrency.int.test.ts` — learning tests that pin down PostgreSQL behaviour (READ COMMITTED default); the app's own fix (compare-and-set + `If-Match` → 412, 8 writers → 1×200 + 7×412) stays in `src/routes/movies.int.test.ts`.

**P3.4a — read-modify-write** (read `duration_minutes`, +1 in JS, write back; 8 concurrent transactions, 100 ms between read and write; pool pre-warmed so all reads happen before the first commit):

| | data | `version` | elapsed |
| --- | --- | --- | --- |
| no lock | **+1** (7 updates lost) | +8 | < 8 × 100 ms (overlapping) |
| `SELECT … FOR UPDATE` | +8 | +8 | ≥ 8 × 100 ms (queued on the row lock) |

`version = version + 1` is computed in SQL on the newest row version (the UPDATE waits for the row lock, then re-evaluates on the committed row), so the ETag moved 8 times while the data moved once — a version column only protects writes that **check** it. Comparison: ETag/compare-and-set fails fast (412, the client decides) and holds no lock across the client's think time; `FOR UPDATE` serializes and keeps a pool connection busy per waiter — fine inside one short transaction, wrong across an HTTP round trip.

**P3.4b — write skew** (test-only table `p3_on_call`, invariant "at least one doctor on call"; each transaction counts, then takes only its own row off call; both read before either writes):

| | result | on call after |
| --- | --- | --- |
| READ COMMITTED | both `off` | **0 — invariant broken** (different rows → no row-lock conflict) |
| SERIALIZABLE | one `off`, one **40001** | 1 |
| SERIALIZABLE + bounded retry (≤ 3, jittered backoff, whole transaction) | `off` + `declined`, attempts [1, 2] | 1 |

Takeaways: row locks and version columns do not protect invariants that span rows; options are SERIALIZABLE + retry of the whole transaction (only safe if the transaction has no side effects outside the DB), an explicit lock on what the invariant reads (`SELECT … FOR UPDATE` on all rows checked, or an advisory/parent-row lock), or a constraint that encodes the invariant. The app has no such cross-row invariant today (`review_jobs` uses a partial unique index for its "one active job per movie version" rule — the constraint option).

## P3.5 Pool exhaustion + row lock (owner run 2026-12-09, `scripts/p3-lock-drill.sh`, output `docs/perf/runs/p3-5-lock-drill.txt`)

Setup: API on the host (`nebula`, no replica: the read pool is a second `Pool` to the primary), pool max 10 per pool, `statement_timeout` 2 s, `connectionTimeoutMillis` 5 s, readiness check timeout 800 ms. A psql session holds `FOR UPDATE` on movie A for 20 s; at t=1 s 40 parallel `PATCH /v1/movies/A`; at t=1.7 s `GET /v1/movies/B` (unlocked), `GET /v1/movies?limit=5`, `/readyz`.

| request | result | time | mechanism (prediction written before the run) |
| --- | --- | --- | --- |
| PATCH, 3 waves of 10 | **500 `INTERNAL_ERROR`** | 2.14 / 4.19 / 6.21 s | a client per PATCH, `UPDATE` waits on the row lock, `statement_timeout` cancels at 2 s, the next wave gets the freed clients |
| PATCH, 10 others | **500 `INTERNAL_ERROR`** | 5.01–5.04 s | never got a client: pool wait bounded by `connectionTimeoutMillis` |
| `GET /v1/movies/B` (row not locked) | **500** | 5.01 s | reads the write pool (read-after-write path) → queued behind the PATCHes → pool wait timeout |
| `GET /v1/movies?limit=5` | 200 | 0.03 s | cache hit (read pool untouched) |
| `/readyz` | **503**, `postgres_write: down`, `postgres_read: up` | 0.81 s | write ping could not get a client within 800 ms |
| after the holder committed: PATCH / `/readyz` | 200 / 200 | 13 ms / 9 ms | recovery immediate; `version` 1 → 2 (only the recovery PATCH wrote) |

Server side (1-s samples): 10 app sessions `active`, **1 × `Lock:transactionid` + 9 × `Lock:tuple`** (the first waiter holds the tuple lock and waits for the holder's xid, the rest queue on the tuple); holder `Timeout:PgSleep`. Client side: `pg_pool_connections{pool="write"}` total 10 / idle 0 / **waiting 30 → 33 → 23 → 13 → 0**. Every count and time matched the prediction.

Findings:

1. **One row lock takes out the whole write path of the instance, not just that row.** 10 waiters × 2 s = 5 failed PATCHes/s is the instance's whole write-pool throughput while the lock is held; unrelated reads that go through the write pool (`GET /v1/movies/:id`) and the in-process cache-invalidation worker (`PG.writeQuery`/`PG.transaction`) queue behind them. Waiting peaked at 33 = 30 PATCH + `get-other` + readiness ping + one more — most likely the cache-invalidation worker (hypothesis, not checked).
2. **Lock wait and pool wait surface as HTTP 500 `INTERNAL_ERROR`** — indistinguishable from a bug for clients, alerts and the error budget. Which of the two errors hit which request is inferred from timing (2/4/6 s vs 5.0 s); API log lines (57014 / pool timeout) were not captured.
3. **`/readyz` → 503 on every instance that serves the hot row.** With k8s readiness that pulls pods out of rotation for a problem a restart or another pod cannot fix (all pods share the lock) — the cascade the liveness design avoids.
4. **The waits are long by design**: a waiter holds a pooled client for the full `statement_timeout`; nothing fails fast on a lock.
5. `pg_stat_activity` cannot tell the two pools apart: both use `application_name = movies-api:primary` when no replica is set (9 idle "primary" sessions in the samples belong to the read pool).

Script fixes after the first run: blocked sessions counted as (blocked, blocker) pairs (`blocked=46`) → `count(DISTINCT pid)`; the PATCH summary printed `2,00-6,00 s` (awk under uk_UA) → `LC_ALL=C`.

### P3.5 fix — fail fast on locks, typed database errors (2026-12-09, owner approved items 1 + 2)

- **`lock_timeout`** as a pool startup option next to `statement_timeout` (`src/infrastructure/postgres.ts`), `PG_LOCK_TIMEOUT_MS` default **500** (`src/config/env.ts`). Applies to every process on `PgService` (API, worker, CLI, MCP). Worker paths checked: outbox relay / cache invalidation / retention claim with `SKIP LOCKED` (never wait); review and document claims (`FOR UPDATE`, short transactions) already treat a claim error as `infrastructure_retry` without counting an attempt. Migrations use their own connection (`lock_timeout=5s`, `scripts/migrate.ts`).
- **Error mapping** in `errorHandler` (`fromDatabaseError`, `src/utils/errors.ts`): `55P03` → **503 `RESOURCE_LOCKED`** + `Retry-After: 1` (transaction rolled back, safe to retry); `57014` with "statement timeout" → **504 `DEPENDENCY_TIMEOUT`** (no `Retry-After`; `57014` from `pg_cancel_backend()` stays 500); pool timeouts (no SQLSTATE, matched by message: "timeout exceeded when trying to connect", "Connection terminated due to connection timeout") → **503 `DEPENDENCY_UNAVAILABLE`** + `Retry-After: 1`. Still 5xx by decision: a held lock / saturated pool is a server-side condition and must stay in the error budget, but is no longer indistinguishable from a bug. Envoy retries reads only (P10.6), so a 503 on PATCH is never retried at the edge.
- Tests: `src/utils/errors.test.ts` (mapping; pool messages produced by the installed pg-pool with a fake Client — an upgrade that rewords them fails the test; `errorHandler` status/body/`Retry-After`), `env.test.ts` (default/override/validation), integration: `postgres-concurrency.int.test.ts` → waiter gets `55P03` in 0.45–1.5 s; `movies.int.test.ts` → PATCH on a locked row = 503 `RESOURCE_LOCKED` + `Retry-After`, row and outbox untouched. P3.4a `FOR UPDATE` test sets `SET LOCAL lock_timeout = '5s'`: its ~700 ms queue is the behaviour under test.
- Not done (owner decision pending): readiness independent of pool saturation (item 3), `application_name` per pool (item 4), `idle_in_transaction_session_timeout`.

**Re-run after the fix (owner, 2026-12-09, `docs/perf/runs/p3-5-lock-drill-after.txt`; same setup, 40 PATCH, holder 20 s):**

| | before (500 everywhere) | after |
| --- | --- | --- |
| PATCH on the locked row | 40 × 500 `INTERNAL_ERROR`, 2.1–6.2 s | **40 × 503 `RESOURCE_LOCKED`**, 0.62–2.78 s, 5 waves ≈ 0.5 s apart |
| pool wait timeouts | 10 | **0** |
| `GET /v1/movies/B` (unlocked) | 500 after 5.0 s | **200 after 1.65 s** (queued behind the PATCH waves) |
| `/readyz` | 503 (0.81 s) | 503 (0.80 s) — unchanged, item 3 not done |
| write pool `waiting` | 30 → 33 → 23 → 13 → 0, empty at ~6.7 s | 30 → 15 → 0, empty at ~3.4 s |
| all drill requests done | t = 7.4 s | t = 4.0 s |
| recovery | 200 / 200 | 200 / 200 (`version` 2 → 3, recovery PATCH only) |

Predictions vs result: "503 in ~0.5-s waves, no pool timeout, B → 200" held; "all PATCH done by ~2.5 s" missed slightly (2.78 s: 5 waves, not 4 — `get-other`, the readiness ping and one more waiter took slots; each wave ≈ 0.52 s = lock_timeout + BEGIN/ROLLBACK); B 1.65 s vs "≤ ~1.5 s". Failed-request throughput of one pool rises from 10 per 2 s to 10 per ~0.5 s, so the queue empties ~4× faster and unrelated work gets through. The lock still makes every write to that row fail for as long as it is held — `lock_timeout` bounds the damage, it does not remove the cause (the long transaction).

### P3.5 items 3 + 4 — readiness vs pool saturation, pool names (2026-12-09, owner approved)

- **Readiness** (`PG.ping`, `src/infrastructure/postgres.ts`): one dedicated `Pool` with `max: 1` per target (primary, read target), created on the first probe (only the API probes), closed in `closeConnection()`. `/readyz` now answers "is PostgreSQL reachable", not "is the app pool free": a hot row lock shared by all pods no longer takes every pod out of rotation (with Envoy that would have failed even cache-served reads). Saturation is reported by `pg_pool_connections{state="waiting"}` and the existing alert `PgPoolWaiting` (`> 0 for 2m`, runbook updated in `observability.md`). Trade-off: an instance with a saturated pool stays in rotation — per-instance load shedding via readiness is gone (it was also the cascade); +2 server connections per API instance. LAB: behind PgBouncer the probe would test the bouncer.
- **`application_name`** = `<SERVICE_NAME>:<pool>`: `movies-api:write|read|health-write|health-read`, worker `movies-worker:write|read`, … (was `movies-api:primary` for every pool and every process, `:replica` only with a replica). Bounded values (service enum × 4) — it becomes a postgres_exporter label.
- Tests: `postgres.test.ts` — app pool names + both timeouts in startup options; `ping()` uses its own `max: 1` pool, reused by the next probe, never the app pool.

**Run 3 after items 3 + 4 (owner, 2026-12-09, `docs/perf/runs/p3-5-lock-drill-run3.txt`):** PATCH 40 × 503 `RESOURCE_LOCKED` in 0.60–2.77 s (as run 2); `GET /v1/movies/B` 200 in 1.68 s; **`/readyz` 200 in 3 ms during the lock** (`postgres_write: up`; was 503 in runs 1–2); recovery 200/200, `version` 3 → 4. Samples now separate the pools: `movies-api:write` = the 10 lock waiters (1 × `transactionid` + 9 × `tuple`), `movies-api:read` and `movies-api:health-write|read` idle, write pool `waiting` 31 → 13 → 0. All predictions held.

Correction to finding 5: 8 idle sessions still named `movies-api:primary` appear in every sample of run 3 with ages that keep resetting (periodic use) — the API was restarted on the new code, so they most likely belong to the **worker process still running the old code** (same `PgService`, old hardcoded name). The "9 idle read-pool sessions" of run 1 were therefore probably the worker as well (hypothesis; check after a worker restart: expect `movies-worker:write|read`).

## P3.6 Replica lag

### P3.6a — replication recon (owner run 2026-12-09, `scripts/p3-replica-recon.sql`, output `docs/perf/runs/p3-6a-recon.txt`)

| | primary :5432 | R1 :5433 | R2 :5434 |
| --- | --- | --- | --- |
| role | primary | standby, `hot_standby` on | standby, `hot_standby` on |
| replication | — | physical streaming, **async** (`synchronous_standby_names` empty), slot `nebula_replica1` | same, slot `nebula_replica2` |
| position | `3/A0000000` | receive = replay = `3/A0000000` (0 bytes behind) | same |
| `movies` | 1 000 007 rows, max `version` 6 | identical | identical |
| version | PostgreSQL 17.12 (Homebrew) | same | same |

All three servers hold all databases (`nebula`, `movies_test`, …) — physical replication copies the cluster. User `volodymyr` is superuser + `pg_monitor` on all → can run `pg_wal_replay_pause()/resume()`.

Findings:

1. **Time-based lag lies on an idle primary:** both standbys show `now() - pg_last_xact_replay_timestamp()` = **24 min 58 s** with **0 bytes** behind — no transaction committed on the primary since 17:43. Any alert on that expression (postgres_exporter's standby-side lag is this formula) fires on a quiet system. The alert must use bytes (`pg_wal_lsn_diff`) or the primary-side `replay_lag`, or combine time with "bytes > 0".
2. **`max_slot_wal_keep_size = -1` (unlimited) with two active physical slots:** a standby that disconnects keeps its slot's `restart_lsn`, and the primary retains WAL until the disk fills — the slot protects the replica at the cost of the primary. Production sets a cap (the slot is then invalidated, the replica needs a re-clone) and alerts on `wal_retained`. Not changed here (owner's local server config).
3. **Pausing replay should not make the primary retain WAL** (hypothesis): a physical slot's `restart_lsn` follows the standby's *flush* position, and the WAL receiver keeps receiving/flushing while replay is paused — the unreplayed WAL piles up in the standby's `pg_wal` instead. To be measured in P3.6b (slot `wal_retained` during the pause).
4. `hot_standby_feedback` off + `max_standby_streaming_delay` 30 s: a replica query that conflicts with replayed cleanup can be cancelled after 30 s; app reads are capped by `statement_timeout` 2 s, so not expected to matter.

### P3.6b preflight — the replica was never used (2026-12-09)

First drill attempt stopped in its preflight: no `movies-api:read` session on R1 although `.env` has all four `PG_REPLICA_*`. Cause (reproduced with `loadConfig`): validation counts a variable as set when it is `!== undefined`, but the replica object was built with `HOST && USER && PASSWORD` — the owner's `PG_REPLICA_PASSWORD` is empty (local trust auth), `""` is falsy → `replica = null` → reads silently went to the primary. Fixed in `src/config/env.ts` (same `!== undefined` rule), regression tests in `env.test.ts` (empty password → replica, partial → fail fast). This also explains `movies-api:read` on the primary in P3.5 run 3. Lesson: a "fallback to primary" with no log line hides misconfiguration — the drill preflight (session must exist on the replica) caught it.

### P3.6b/c — stale reads from a paused replica (owner run 2026-12-09, `scripts/p3-replica-lag-drill.sh`, output `docs/perf/runs/p3-6b-replica-lag.txt`)

API with the read pool on R1 (:5433), replay on R1 paused ~5.8 s, movie A = newest movie (version 6).

**b — read-your-writes across primary and replica (no cache):**

| step | result | prediction |
| --- | --- | --- |
| `PATCH A` | 200, version 7 | — |
| `GET /v1/movies/A` (primary) | version 7, `ETag "7"` | new ✔ |
| `GET /v1/movies?limit=62` (miss → R1) | **A version 6** | old ✔ |
| `PATCH A` with `If-Match: "6"` (from the list) | **412 `PRECONDITION_FAILED`** | 412 ✔ |
| `/readyz` | 200, `postgres_read: up` | 200 ✔ (probe checks reachability, not lag) |
| primary, slot `nebula_replica1` | `replay_behind_bytes` 22 480 → 23 736, `flush_behind_bytes` **0**, `slot_wal_retained` **0 bytes** | ~0 ✔ — pausing replay does not make the primary keep WAL: the slot follows the standby's flush |
| primary `replay_lag` | **1.3 ms → 0.48 s** while replay was stalled for 5.5 s | — |
| R1 `since_last_replayed_xact` | **1 h 04 min** (idle primary before the drill) | — |

**c — list cache filled from the paused replica** (list polled every ~1 s, as live traffic):

- `PATCH A` → version 8 at t = 0.53 s; every poll during the pause → version 6 (stale).
- Replay resumed at t = 6.04 s; **R1 showed version 8 after 50 ms** (first check).
- **The list stayed stale for 71.2 s after the replica caught up** (fresh at t = 77.2 s, 76.7 s after the PATCH). Mechanism: the immediate invalidation and the outbox worker's (~1 s later) both bumped `movies:list:version` while R1 was paused; the next miss after each bump read R1 and cached version 6 under the new key with TTL 60–75 s; nothing bumps the key once the replica catches up, so the stale page lives until its TTL. Predicted "~55–75 s after resume" ✔ (this entry happened to get ~75 s).

Findings:

1. **Effective staleness of the cached list = replica lag + up to 75 s**, not the replica lag. Any lag longer than the worker's re-invalidation (~1 s) under read traffic is enough to poison the cache for a full TTL. 50 ms of real catch-up became 71 s of stale responses.
2. **Clients that take `version` from the list get 412** for the whole stale window — the ETag protocol stays correct (no lost update), but the list cannot be used to obtain an ETag; `GET /v1/movies/:id` (primary) can.
3. **Lag metrics:** primary-side `replay_lag` is computed only when the standby replays something — during a full stall it showed 0.48 s after 5.5 s; standby-side `now() - pg_last_xact_replay_timestamp()` showed 1 h on an idle primary. **Only byte lag was right in both cases** (`pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)` on the primary: 0 when idle, growing during the stall). Alert design (P3.6f): bytes > 0 sustained (stall), not a time threshold.
4. Hypothesis 3 of P3.6a confirmed: `flush_behind_bytes` 0 and slot retention 0 during the pause — the WAL waits on the standby.
5. Readiness does not see lag (by design: a lagging replica is still a working replica; routing around lag is the read path's job, not the pod's).

### P3.6d/e — decision and fix (2026-12-09, owner chose B)

Options compared (session answer): A keep eventual (stale up to lag + TTL), **B cache-filling miss reads the primary**, C LSN-gated replica read (store the commit LSN in Redis, read the replica only if `pg_last_wal_replay_lsn()` ≥ it), D shorter TTL. B chosen: the list is ≈ 99.98% cache hits (P2.1), so the replica offloads almost nothing for it; C solves a problem this endpoint does not have.

Implementation (`src/modules/movies/movies.service.ts`): `getMovies` passes `consistency = "strong"` when the page will be cached, `"eventual"` (replica) when Redis failed (nothing cached → staleness bounded by the lag; offload matters most during a Redis outage). The agent tool `listMovieSummaries` stays on the replica (uncached; lag only). Tests: `movies.service.test.ts` (miss → `writeQuery`, not `readQuery`; Redis down → `readQuery`, no cache write), `src/routes/movies.test.ts` list tests now mock the primary for misses (route tests passed, owner 2026-12-11). Remaining risk: the miss burst after each version bump now lands on the primary (P2.5, not measured).

**Re-run after B (owner run 2026-12-11, output `docs/perf/runs/p3-6e-replica-lag-after.txt`).** Same drill, R1 paused ~5.7 s, movie A version 8. Preflight fixed first: with Redis up the lazy read pool never connects to R1, so the check now accepts `movies-api:health-read` (opened by `/readyz` on the read target) — the run had exactly that one session on R1.

| step | run 1 (before B) | re-run (after B) | prediction |
| --- | --- | --- | --- |
| list on a miss after `PATCH` (R1 paused) | old version | **new version 9** | new ✔ |
| `PATCH` with `If-Match` from the list | 412 | **200** (version 10) | 200 ✔ |
| list polls during the pause (after `PATCH` → 11) | stale every poll | **fresh from poll 1, 26 ms after the PATCH** (6/6 fresh) | fresh ✔ |
| stale after replay resumed | 71.2 s | **0** | ✔ |
| R1 catch-up after resume | 50 ms | 45 ms | — |
| `/readyz` | 200 | 200 | ✔ |

- R1 stayed on version 8 during the whole pause (`received_not_replayed_bytes` 15 776 → 17 576) and nobody noticed: no app read goes there while Redis is up. The drill script's labels "(R1, cache miss)" and its summary line "list fresh 60 ms after replay resumed" are from run 1's logic — the list was fresh before the resume.
- Lag metrics, again (input for P3.6f): during the stall primary `replay_lag` showed 0.08 → 0.50 s, R1 `since_last_replayed_xact` 15 min (idle primary), and **after** R1 caught up (`replay_behind_bytes` 0) `replay_lag` still showed **5.1 s** — a stale value until the next replay. Byte lag was right in all three states.

### P3.6f — byte-based replication alerts (2026-12-11)

Recon (owner, Prometheus): postgres_exporter v0.17.1 already exposes byte metrics on the primary through its built-in legacy server queries (label `server`) — no custom query or compose change needed: `pg_stat_replication_pg_wal_lsn_diff` (current WAL − `replay_lsn`, per walsender), `pg_stat_replication_pg_current_wal_lsn_bytes`, `pg_replication_slots_active`, `pg_replication_slots_pg_wal_lsn_diff` (WAL retained by the slot). `pg_replication_lag_seconds` exists but is the standby-side time formula (0 on the primary) — not used. Label quirks: `slot_name` on `pg_stat_replication_*` is a number (most likely the walsender pid), `application_name` = `walreceiver` for both standbys.

Rules `observability/prometheus/rules/postgres-replication.rules.yml` + `tests/postgres-replication.rules.test.yml` (runbooks in `observability.md`):

| alert | expr | covers |
| --- | --- | --- |
| `PostgresReplicaReplayStalled` | lag bytes > 0 **and** replay position (`current − diff`) unchanged over 2m, for 1m | the drill: paused/broken replay; silent when idle (lag 0) and on a healthy standby under writes (position moves); 2m > `max_standby_streaming_delay` 30 s |
| `PostgresReplicaLagHigh` | lag > 64 MiB for 5m (guess) | standby alive but not keeping up |
| `PostgresReplicationSlotInactive` | slot `active == 0` for 5m | standby gone → slot retains WAL (`max_slot_wal_keep_size = -1`) |
| `PostgresReplicationSlotRetainingWal` | slot retains > 1 GiB for 5m (guess) | disk risk on the primary |
| `PostgresReplicationMetricsMissing` | `absent(pg_replication_slots_active)` unless exporter/PG down, for 10m | exporter upgrade drops the legacy queries → rules above go silent |

A stall is a frozen position, not a lag threshold: in the drill the lag was 15–17 KB, below any sane threshold, and a healthy async standby under writes is also always a little behind.

Verified (assistant): `promtool check rules` (34 rules) + `promtool test rules tests/*.test.yml` — 6/6 files pass (new file: stall under writes vs healthy, stall on an idle primary, idle silent, lag high, slot inactive → retaining, metrics missing vs exporter down). Added after the live run: idle primary, one write, behind for one scrape → silent.

**Live run (owner, 2026-12-11, `docs/perf/runs/p3-6f-replay-stalled.txt` + `node scripts/watch-alerts.ts PostgresReplicaReplayStalled`):** R1 paused ~10:34:24, PATCH at +0.2 s → **pending 10:34:38** (first scrape with lag), **firing 10:35:40** (62 s, `for: 1m`), replay resumed by the exit trap at +107 s (~10:36:11) → **resolved 10:36:25**. Only R1's walsender (`slot_name=11611`) fired; R2 silent.

- Prediction "~3–3.5 min" was wrong in mechanism: on an idle primary the replay position was already still before the stall, so `changes(...[2m:]) == 0` held from the first lagging scrape; the delay is `for: 1m` alone. Under writes it is up to 2m + 1m. Rule comment corrected; still above `max_standby_streaming_delay` 30 s.
- **Replay-based confirmed indirectly:** during the pause `flush_behind_bytes` stayed 0 while R1's `replay_behind_bytes` was 18 192 → 16 777 312 (a WAL segment switch during the pause, cause not checked); the alert fired, so the exporter's `pg_wal_lsn_diff` cannot be flush-based. The Prometheus value was not compared with the drill's number directly.
- Drill bug: replay is resumed inside the poll loop, so `PAUSE_S=240` with the default `POLL_MAX_S=100` ended in the trap after ~107 s ("list still stale after 100 polls" is that artefact — all 100 polls were fresh). Script now refuses `PAUSE_S + 10 > POLL_MAX_S`.

## Board rank — manual card order (2026-12-14, owner-approved, PR #24)

Rollout order and owner commands: `docs/practices.md` §3 (single home). Here: mechanism, decisions, failure modes.

**Model.** `movies.rank numeric` (unconstrained), ascending = top of a status column; board order `ORDER BY rank, id` (id breaks ties → total order for the keyset). Index `movies_status_rank_id_idx (status, rank, id)`.

| Decision | Why | Alternatives rejected |
| --- | --- | --- |
| Fractional rank, midpoint on drop (1, 2 → 1.5) | one row written per move, no renumbering | integer gaps (frequent renumbering), separate order table |
| `numeric` without `(p,s)` | a midpoint always exists; `numeric(p,s)` rounds into a tie | `float8` (~52 bisections at one spot → `a == b`), LexoRank strings (same growth, more code) |
| Midpoint as `trim_scale((a + b) * 0.5)`, not `/ 2` | numeric division rounds to a scale PG picks (≥ 16 significant digits, not more than the inputs' scale once that is larger) → a deep bisection could round onto a neighbour; multiplication is exact (+1 digit); `trim_scale` keeps ranks and cursors short | — |
| Server computes the rank from `position: {aboveId, belowId}` (current DB ranks) | the client's view may be stale; a stale/impossible position → 409 `POSITION_CONFLICT`, never a silent wrong order | client sends a number |
| One neighbour = directly next to it (midpoint with the next/previous card read from the DB, `± 1` only at the real edge; moved card excluded) | a partly loaded column: "after the last card I see" must not jump over unloaded cards in `(a, a + 1)` | `a ± 1` (first version, changed before merge) |
| "Top" without a position (INSERT, status change from the details page) = `-extract(epoch FROM clock_timestamp())` | reads nothing (no `min()` scan before the index existed), no race between two "min − 1" writers; backfill ranks are positive → new cards always above | `min(rank) − 1` |
| Neighbours read without locks | `FOR SHARE` would let two crossing moves (X next to A while A moves next to X) deadlock | serialising moves per column |
| Board read only with `status` + `sort=rank` (400 otherwise) | `(status, created_at)` has no index; a rare status would walk the whole created_at index | a status filter on the list |
| Board pages cached under the list version key, prefix `movies:v2:board:`, label `cache="movies_board"` | one version bump (every movie write) invalidates list and board | own version key |
| Backfill does not bump `version` (owner) | rank is in no response → ETag stays honest; a bump = false 412 for every open editor + 1M invalidations | bump |
| Index built after the backfill; contract (5a DEFAULT + `CHECK NOT VALID`, 5b `VALIDATE` + `SET NOT NULL`) only after it, in two migrations | backfill UPDATEs skip index maintenance; a NOT VALID CHECK is enforced on every UPDATE (a NULL-rank row's PATCH would 500); ADD + VALIDATE in one transaction would hold ACCESS EXCLUSIVE through the scan | — |

**Failure modes (accepted, `// LAB:` in code).** Two drops into one gap at once → equal ranks, order by id (int test). A neighbour moved concurrently after our read → the card lands next to its old place. Repeated drops at one spot grow the rank ~1 digit per 3.3 moves: no rebalance; metric `movies_rank_scale` (histogram of fractional digits per move); the board cursor (`board-cursor.ts`, max 512 chars) holds ~340 rank characters. DB clock stepping back (NTP, failover) can put a new card below an earlier "top" card. Before the backfill, NULL-rank rows are not on the board (`rank IS NOT NULL` in the read). Neighbour checks run before the version check: stale position + stale ETag → 409, not 412.

**Verification.** Assistant: `tsc`, unit tests (cursor, validation, service: cache key/label, self-neighbour 400), CI on PR #24 green. **Not run yet (owner):** `src/routes/movies-board.int.test.ts` (midpoints, edges, 80 drops in one gap → 82 distinct ranks / scale 80, concurrent drops, 409 cases, If-Match, cache, idempotent replay), the dual-write block in `src/routes/movies.int.test.ts`, `src/modules/movies/rank-backfill.int.test.ts`; migrations + backfill on the app DB (HOT/dead tuples before/after, hypothesis: mostly non-HOT on the densely packed seed table); `EXPLAIN (ANALYZE, BUFFERS)` of a column page (hypothesis: Index Scan on `movies_status_rank_id_idx` with the row comparison `(rank, id) > (…)` as an index condition); `pgstatindex` near the column tops (hypothesis: 50/50 splits as in P3.3).

**Rollout result (2026-12-14, session 43).**
- **Bug found by the integration tests, PR #26:** every movie PATCH returned 500 — `42P08 inconsistent types deduced for parameter $2`: `movies.status` is `varchar(50)`, `SET status = $2` deduced `varchar` while the new `status IS DISTINCT FROM $2` / `n.status = $2` deduced `text` (varchar has no operators of its own). Fix: `$2::text` at every use. Unit tests mock PG, and integration tests were not in CI → CI job `integration` added (PR #28, `docs/progress/cloud.md` §7).
- App DB (owner): P5.4b → rank column → backfill (1 000 009 rows ranked: draft 210 234, published 699 894, archived 89 881; 0 NULL) → index (`indisvalid = true`) → contract 5a/5b (`\d movies`: `rank numeric NOT NULL DEFAULT (- EXTRACT(epoch FROM clock_timestamp()))`, `movies_rank_finite` validated). Kind on image `board-rank.1`, board drag works in the browser (owner).
- `movies_test` needed a `TRUNCATE` before 5b: rows left by earlier test runs (NULL rank) failed `VALIDATE` with 23514 and 5b rolled back cleanly — the same guard would stop 5b on any DB with a missed row.
- **Not recorded:** HOT/dead tuples after the backfill (the pasted `pg_stat_user_tables` had the scan columns, not `n_tup_upd`/`n_tup_hot_upd`); EXPLAIN of a column page — the first attempt used an unaliased `rank::text`, so `ORDER BY rank` sorted the TEXT output column (`10 < 100 < 1000 < 2`) and used no index (correct query: `docs/practices.md` §3). Hypotheses above (mostly non-HOT, Index Scan with the row comparison as index condition) remain unchecked.

**Contract SQL (approved by the owner 2026-12-14; write the files only after the app-DB backfill, `remainingNull = {}`).** Two migrations, so the ACCESS EXCLUSIVE of 5a is not held through 5b's scan.

5a `<ts>_movies_rank_not_null_check.sql` — Up: `ALTER TABLE movies ALTER COLUMN rank SET DEFAULT (-extract(epoch FROM clock_timestamp())), ADD CONSTRAINT movies_rank_not_null CHECK (rank IS NOT NULL) NOT VALID;` Down: `ALTER TABLE movies DROP CONSTRAINT movies_rank_not_null, ALTER COLUMN rank DROP DEFAULT;` (DEFAULT keeps rank-less inserts valid: `seed-movies.sql`, pgbench, `insertMovie` test helper, psql; same expression as `TOP_OF_COLUMN_RANK_SQL` — later the explicit INSERT value can go.)

5b `<ts>_movies_rank_set_not_null.sql` — Up: `ALTER TABLE movies VALIDATE CONSTRAINT movies_rank_finite; ALTER TABLE movies VALIDATE CONSTRAINT movies_rank_not_null; ALTER TABLE movies ALTER COLUMN rank SET NOT NULL;` then, as a separate statement, `ALTER TABLE movies DROP CONSTRAINT movies_rank_not_null;` Down: `ALTER TABLE movies ALTER COLUMN rank DROP NOT NULL, ADD CONSTRAINT movies_rank_not_null CHECK (rank IS NOT NULL) NOT VALID;`

Same commit (owner decision): delete `scripts/backfill-movie-rank.ts`, `src/modules/movies/rank-backfill{,.int.test}.ts` and the "pre-backfill row" test in `src/routes/movies.int.test.ts` (that state can no longer exist); add int tests: INSERT without rank takes the default (top), `UPDATE … SET rank = NULL` → 23502.
