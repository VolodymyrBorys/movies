# Current phase: P3 — PostgreSQL internals and performance

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P11 (IaC + CD without a cloud; closed with open items 2026-12-09): `docs/learning/phases.md` → Phase 11 (list "Open at closure"), `docs/progress/cloud.md`. After P3: P4 Redis (owner, 2026-12-09)._

## Status (current since 2026-12-09; plan approved 2026-12-09)

Done earlier (block C, 2026-11-19): CRUD, `If-Match`/ETag → 412 (lost update reproduced and fixed), expand/contract NOT NULL; keyset plan on 1M rows (P0). Findings to investigate: `docs/progress/postgres.md` → Findings for P3.

- **P3.1a done (owner, 2026-12-09):** `scripts/p3-outbox-health.sql` on `nebula`: 17 / 99 rows, all done, nothing ever deleted; cache-invalidation claim plan already has `Sort Key: id` above the partial index scan (relay has none); `shared_buffers` 128 MB < 335 MB `movies` heap. Details `docs/progress/postgres.md` → P3.1a.
- **P3.1b done (owner run, 2026-12-09):** 200k done + 100k pending in `movies_test`: `ORDER BY id` → planner walks the **pkey** over all 200k done rows (18.8 ms, 4211 buffers; no Sort — prediction wrong in mechanism), `ORDER BY available_at, id` → pending index, 25 rows (0.035 ms, 53 buffers). Fix applied in `cache-invalidation.ts` + regression integration test (passed, owner). Details `postgres.md` → P3.1b.

- **P3.1c (2026-12-09):** retention plan measured (`scripts/p3-retention-plan.sql`: backlog batch ~2 ms with or without index; "nothing to delete" batch 21 ms per 100k rows without index vs 0.03 ms with) → owner: no new index; implemented `src/workers/outbox-retention.ts` + runner in the worker (7 days, batch 1000, every 10 min, metrics `outbox_retention_*`); unit + integration tests pass (integration: owner). Details `postgres.md` → P3.1c.

- **P3.1 done (2026-12-09):** step 3 (`scripts/p3-retention-vacuum.sql`, committed in movies_test): 200k rows deleted in 350 ms (200 batches); 200k dead tuples cleaned by autovacuum 31 s later without tuning; heap stays 3627 blocks (freed pages at the start, live tail blocks truncation); 100k new rows land in blocks 0–1428 (space reused, no growth). P3.2 (`CREATE INDEX CONCURRENTLY`) moves into P3.3: the retention index was not needed.

- **P3.3a/b done (2026-12-09):** `nebula` DESC keyset index 69 MB, 50.7% leaf density, 99.98% fragmentation; `pgstattuple` in `nebula` and `movies_test`. Probe (movies_test, 1M organic inserts): DESC 50% / ASC 90% (38.6 MB); REINDEX of DESC decays to 84% after +10% rows; queries differ little (10k rows: 546 vs 507 buffers) — the win is size. Details `postgres.md` → P3.3.
- **P3.2 via P3.3 (2026-12-09, owner approved the TS exception):** migrations `1796821249070_movies_created_at_id_asc_idx.ts` (expand: `CREATE INDEX CONCURRENTLY … (created_at, id)`) and `1796821249071_drop_movies_created_at_id_desc_idx.ts` (contract), both `noTransaction()`. Drill: `scripts/p3-cic-insert.pgbench` (insert load), `p3-cic-watch.sql`, `p3-cic-verify.sql` (amcheck `heapallindexed`, pending approval), `p3-cic-cleanup.sql`. Not applied yet.

- **P3.2 done (owner, 2026-12-09):** expand under 200 inserts/s: 17 803 inserts, 0 failed, max lag 28 ms; `bt_index_check(heapallindexed)` passed; new ASC index 39 MB / 89.9%, planner switched to `Index Scan Backward`. Contract (`DROP INDEX CONCURRENTLY`): 12 001 inserts, 0 failed, 0 lock waiters in 137 snapshots. `amcheck` created in `nebula` (owner approval). DESC index gone: 69 → 40 MB.

- **P3.3 done (2026-12-09):** `n_distinct` target 100 → 1000 moves the estimate 0.73 → 0.94 (actual 0.98) but changes no plan → no `SET STATISTICS`; `pg_buffercache` (approved): 128 MB `shared_buffers` full, heap lifetime hit 68%, RAM 16 GB; visibility map: 47.7% of `movies` pages not all-visible (autovacuum never ran: 20% threshold), one VACUUM (0.92 s, 192 MB WAL) → index-only scan heap fetches 154 890 → 0, buffers −82%; no autovacuum tuning (app queries need the heap anyway). Optional, not run: `shared_buffers` 1 GB experiment. Details `postgres.md` → P3.3c/d.

- **P3.4 done (2026-12-09, integration tests passed, owner):** `src/infrastructure/postgres-concurrency.int.test.ts` — read-modify-write without lock loses 7 of 8 increments while `version` moves +8; `FOR UPDATE` keeps all 8 at 8× latency; write skew under READ COMMITTED breaks a two-row invariant, SERIALIZABLE aborts one with 40001, bounded retry makes the loser decline. Details `postgres.md` → P3.4.

- **P3.5 done (2026-12-09; drill ×3 + integration tests passed, owner):** one `FOR UPDATE` held 20 s took out the instance's write path (40/40 PATCH → 500 after 2–6 s, unlocked `GET /v1/movies/:id` → 500, `/readyz` → 503). Fixes (owner-approved items 1–4): `PG_LOCK_TIMEOUT_MS` 500; `fromDatabaseError` → 503 `RESOURCE_LOCKED` / 504 `DEPENDENCY_TIMEOUT` / 503 `DEPENDENCY_UNAVAILABLE`; `/readyz` on dedicated one-connection pools; `application_name` = `<SERVICE_NAME>:<pool>`. Run 3: PATCH 503 in 0.6–2.8 s, unlocked reads 200, `/readyz` 200. Open: worker restart to confirm `movies-worker:*` names. Details `postgres.md` → P3.5.

- **P3.6a done (owner, 2026-12-09):** `scripts/p3-replica-recon.sql` — primary :5432, standbys :5433 (slot `nebula_replica1`) / :5434 (`nebula_replica2`), physical streaming, async, 0 bytes behind; time-based lag shows 25 min on an idle primary (alert must use bytes); `max_slot_wal_keep_size` unlimited. Details `postgres.md` → P3.6a.

- **P3.6b/c done (owner, 2026-12-09):** config bug found by the preflight (empty `PG_REPLICA_PASSWORD` silently disabled the replica; fixed in `env.ts` + tests). Drill on R1: list from R1 stale while by-id is fresh, If-Match with the list's version → 412, `/readyz` 200, slot retains 0 bytes; cached list stale **71 s after R1 caught up in 50 ms** (lag + TTL). Only byte lag reflects a stall. Details `postgres.md` → P3.6b/c.

- **P3.6d/e (2026-12-09, owner chose B):** a list page that will be cached is read from the primary; replica only when Redis is down (nothing cached) and for the agent's `listMovieSummaries`. Unit tests pass (assistant); route tests pass (owner, 2026-12-11). **P3.6d/e done.** **Drill re-run (owner, 2026-12-11):** list fresh from the first poll during the pause (was stale 71 s after catch-up), If-Match from the list → 200 (was 412); after catch-up `replay_lag` still showed 5.1 s with 0 bytes behind. Details `postgres.md` → P3.6d/e.

- **P3.6f (2026-12-11):** exporter already exposes byte lag (legacy server queries, no config change); `observability/prometheus/rules/postgres-replication.rules.yml` — replay stalled (frozen position while behind), lag high, slot inactive, slot retaining WAL, metrics missing; promtool tests pass (assistant). **Live (owner, 2026-12-11):** `PostgresReplicaReplayStalled` pending 14 s after the stalled write, firing after `for: 1m`, resolved one scrape after resume. **P3.6 done.** Details `postgres.md` → P3.6f.

**Next task:** close P3 (move this section to `phases.md`, update roadmap + CLAUDE.md "Current state"), then P4 Redis.

## Owner decisions (2026-12-09)

- Plan and order below approved.
- Retention: processed/published outbox rows deleted after **7 days**; dead-lettered rows are **never** deleted automatically.
- `CREATE EXTENSION pgstattuple` in the local DB `nebula`: approved (P3.3).
- Two working local replicas exist (P3.6 runs; the app uses at most one via `PG_REPLICA_*`, currently unset).
- PgBouncer deferred: the phase plan requires P2 evidence of the need, there is none.
- TS migrations with `pgm.noTransaction()` allowed only for statements that cannot run in a transaction (P3.2). Extensions created with approval: `pgstattuple` (`nebula`, `movies_test`), `amcheck`, `pg_buffercache` (`nebula`).
- Keyset index switched to ASC `(created_at, id)`; no `SET STATISTICS`; no per-table autovacuum tuning; `shared_buffers` experiment optional (owner).
- P3.5: `lock_timeout` 500 ms on every app pool; DB conditions stay 5xx (error budget) but typed; readiness = PostgreSQL reachable, pool saturation = `PgPoolWaiting` alert.
- P3.6: list pages that will be cached are read from the primary (option B; A/C/D rejected, reasons in `postgres.md` → P3.6d/e); replica only when Redis is down and for the agent's `listMovieSummaries`. Lag alert must use bytes, not time.

## Steps

| Step | Scope | Proof |
| --- | --- | --- |
| P3.1 Outbox health + retention | (a) size, dead tuples, autovacuum of both outbox tables; (b) `EXPLAIN` of the claim on a synthetic backlog in `movies_test` — cache-invalidation claims `ORDER BY id` over the `(available_at, id)` partial index (relay already matches its index) → fix the order if a Sort is proven (code only); (c) retention: batched delete of done rows older than 7 days, periodic task in the worker process, metrics; dead-lettered kept | `EXPLAIN (ANALYZE, BUFFERS)` before/after, `pg_stat_user_tables` before/after, integration test |
| P3.2 Online migration | retention index via `CREATE INDEX CONCURRENTLY` (needs a migration outside a transaction — check node-pg-migrate support for SQL files **before** writing the file: the hook forbids editing it afterwards) | writes to the outbox not blocked during the migration (k6 + `pg_locks`) |
| P3.3 Index bloat + statistics | `movies_created_at_id_idx` ~52% full: `DESC` vs `ASC`, `REINDEX CONCURRENTLY` on a copy; `n_distinct(created_at)` + `SET STATISTICS 1000`; `shared_buffers` vs working set | `pgstatindex.avg_leaf_density`, size, buffers |
| P3.4 Concurrency | (a) `SELECT … FOR UPDATE` vs ETag/`If-Match`; (b) write skew under Read Committed vs Serializable with bounded retry on `40001` (test-only tables) | integration tests (owner runs) |
| P3.5 Pool + locks | row lock held in psql + k6: `pg_stat_activity`/`wait_event`, `pg_pool_connections{state="waiting"}`, `statement_timeout` → HTTP status | drill output (owner) |
| P3.6 Replica lag | `pg_wal_replay_pause()` → PATCH → stale list read; decide which endpoints need `strong`; unblocks the P1 replica-lag alert | reproduced stale read (owner) |

Every psql / k6 / migration run is done by the owner (sandbox cannot reach local ports).

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-09)

#### Phase 3 — PostgreSQL internals and performance

**Why.** PostgreSQL is the source of truth and the most likely bottleneck. Understanding plans, MVCC and locks is what turns "the DB is slow" into a specific fix.

**Prerequisites.** P1, P2.

**Scope / exercises.**

- `EXPLAIN (ANALYZE, BUFFERS)`: keyset vs `OFFSET` at deep pages; index-only scans; effect of `VACUUM`/visibility map.
- Findings from the 1M seed (2026-11-19, `docs/progress/postgres.md`): `movies_created_at_id_idx` ~52% full (inserts at the left edge of a `DESC` index) → compare `ASC` index / `REINDEX` / `pgstatindex`; `n_distinct(created_at)` estimated 0.74 vs actual 0.98 → `SET STATISTICS`; check `shared_buffers` vs working set.
- Outbox table health: partial index `WHERE processed_at IS NULL AND dead_lettered_at IS NULL`, dead-tuple growth under load, retention/cleanup job for processed rows (now also `message_outbox`), autovacuum tuning. Hypothesis (2026-11-23): the cache-invalidation claim orders by `id` over the `(available_at, id)` index → Sort on a large backlog; check with `EXPLAIN`.
- ✅ (2026-11-19) Concurrency: lost update reproduced (integration test) and fixed with `If-Match`/ETag → 412; 8 concurrent writers → 1×200 + 7×412. Remaining: compare with `SELECT ... FOR UPDATE`.
- Isolation levels: demonstrate a write-skew anomaly under Read Committed vs Serializable (with retry on `40001`, bounded).
- Replica lag: pause replay (`pg_wal_replay_pause()`), PATCH, then GET → observe stale read; decide which endpoints need `strong` consistency (repository already has the parameter).
- Pool exhaustion and `statement_timeout`: observe `pg_stat_activity`, `wait_event`, lock waits.
- ◐ Online migration: add a column/index without blocking (`CREATE INDEX CONCURRENTLY`, expand/contract), compatible with the running app version. Expand/contract NOT NULL done (C4, 2026-11-19); `CREATE INDEX CONCURRENTLY` remains.
- **PgBouncer (only if P2 proves the need).** Trigger: several app instances push server connections toward `max_connections`, or `pg_pool_connections{state="waiting"}` stays > 0 (P1 metrics + `postgres_exporter`). Experiment: transaction pooling in front of the primary; measure connections, p99 and throughput before/after. Known breakages to handle first:
  - `statement_timeout` is passed as startup `options` → rejected by PgBouncer; `ignore_startup_parameters = options` would silently drop it. Move it to `ALTER ROLE … SET statement_timeout`.
  - Migrations (node-pg-migrate session advisory lock) must connect directly to PostgreSQL, bypassing PgBouncer.
  - No session state across transactions (`SET`, `LISTEN/NOTIFY`, session advisory locks); prepared statements need PgBouncer ≥ 1.21 protocol support.
  - Size `default_pool_size` against the sum of app pools; PgBouncer itself becomes a component to make highly available.

**Expected outcomes.** Written notes per experiment with plans and numbers; optimistic concurrency implemented with tests; outbox cleanup strategy.

**Verification.** Integration tests for 409 on version mismatch; before/after `EXPLAIN ANALYZE`; load test showing the effect.
