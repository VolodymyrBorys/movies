# Phase plans (inactive phases)

_Reference, not read at session start. Moved verbatim from `docs/learning-roadmap.md` §5 (2026-11-23). The active phase lives in `docs/learning/current-phase.md`; phase order and status index: `docs/learning-roadmap.md`. Phase headings keep their original wording (e.g. P1 still says "current phase" — the current phase is in `docs/learning/current-phase.md`)._

### Phase 0 — Foundation and reproducibility (**mostly done**; remaining: optional compose for app deps, optional CI)

**Why.** Every later phase needs a reproducible environment, a working read path and a way to know if the process is healthy. Load-testing a 500, or writing K8s probes without health endpoints, teaches nothing.

**Prerequisites.** None.

**Scope.**

1. ✅ Fix `GET /v1/movies` validation and align code with the DB schema + HTTP-level regression tests.
2. ✅ Schema in the repo as versioned SQL migrations (`node-pg-migrate`, up + down); up → down → up verified by the owner on a disposable DB.
3. ⏸ Local infrastructure definition: PostgreSQL primary + streaming replica, Redis, Qdrant (compose file → approval). Deferred by the owner (2026-11-16); PG/Redis run on the host.
4. ✅ `GET /healthz` (liveness: process alive, no dependency checks) and `GET /readyz` (readiness: not shutting down, PostgreSQL write/read pools respond; Redis is reported but never fails readiness — cache with PG fallback). Shutdown: not-ready → `SHUTDOWN_DELAY_MS` → close.
5. ✅ Config: Redis, `PORT`, `LOG_LEVEL`, `SHUTDOWN_DELAY_MS` in `env.ts` with defaults, so only `PG_*` stay required (no sectioning needed). RAG clients are still outside `env.ts`.
6. ✅ Replace `console.*` with the project logger in non-RAG infrastructure code.
7. Optional: CI with `npx tsc -p .` + `npm test` (CI change → approval).
8. ✅ Integration tests against real PG/Redis (`npm run test:integration`): 14/14 passed (owner, 2026-11-17).
9. ✅ `EXPLAIN (ANALYZE, BUFFERS)` for the second-page keyset query on 1M seeded rows (owner, 2026-11-19): `Index Scan using movies_created_at_id_idx`, row comparison as `Index Cond`, no `Sort`, 5 buffers, 0.11 ms warm; `OFFSET 500000` for comparison: ~38k buffers, 169 ms. Details and findings: `docs/progress/postgres.md`.

**Exercises.**

- Bring the stack up from zero using only the repo; time it; write down every manual step that remained.
- Run migrations up → down → up; verify the app still starts.
- During shutdown, call `/readyz` and confirm it reports not-ready before connections close.

**Expected outcomes.** Anyone can clone, start dependencies, migrate and run the API. Read path works. Health semantics are clear (liveness ≠ readiness).

**Verification.** Integration test against real PG/Redis (`supertest`): GET pages with cursor, PATCH → outbox row created in the same transaction → worker processes it → list version changes. `tsc`, `npm test`.

---

### Phase 1 — Metrics, dashboards and alerting (**closed with open items 2026-12-12**, owner decision; open-items round moved back from `current-phase.md`)

**Closure (owner, 2026-12-12).** Open-items round P1.0–P1.6 (plan approved 2026-12-12; drill log, inventory, runbooks: `docs/progress/observability.md`):

- [x] **P1.0 alert inventory** — `observability.md` → "Alert inventory": seen firing live with a record: `MoviesApiDown`, `RedisDown`, `CacheErrors`, `PostgresReplicaReplayStalled`, `Watchdog`; ALERTS 7d only: `WorkerDown`, `RateLimiterUnavailable`; `PostgresDown` live (run 1) — everything else promtool-only.
- [x] **P1.1 inhibition** — `observability/alertmanager/alertmanager.yml`: `PostgresDown` → `PgPoolWaiting`, `(Message)OutboxBacklogTooOld/Stale`; `RabbitMqDown` → `MessageOutboxBacklogTooOld`, `ReviewConsumersMissing`, `ReviewQueueBacklog`; `WorkerDown` → `MessageOutbox*`, `ReviewConsumersMissing`, `ReviewQueueBacklog`; `RedisDown` → `CacheErrors`. Owner-approved deviations: user-facing symptoms (`HighErrorRatio`, SLO burn, `HighLatencyP99`, `RateLimiterUnavailable`) are never inhibited (a false-positive `PostgresDown` from a broken exporter, 2026-11-17, must not hide user impact); no `MoviesApiDown` rule. `amtool check-config` SUCCESS; proven with synthetic alerts (`OutboxBacklogStale` suppressed by `PostgresDown`, `HighErrorRatio` active), not in a real outage.
- [~] **P1.2 PostgreSQL stopped — run 1 only (partial).** Clean stop = `launchctl bootout` + `pg_ctl stop -m fast` (launchd `keepalive`); `PostgresDown` fired (16 s pending + 62 s), `OutboxBacklogStale`/`MessageOutboxBacklogStale` fired (~3.2 min), app survived, `/readyz` 503. **Finding fixed:** GET returned 500 while PG was down → `fromDatabaseError` maps refused connections (`ECONNREFUSED` incl. `AggregateError`, `57P03`, `08001/08004`) → 503 `DEPENDENCY_UNAVAILABLE` + `Retry-After`, lost connections (`57P01/57P02`, `08000/08003/08006`, `ECONNRESET`) → 503 without it (unit + route tests). Run 2 skipped (owner).
- [x] **P1.3 watchdog** — rule `Watchdog` (`vector(1)`) → Alertmanager webhook every 1m → `node scripts/deadman.ts` (logic `src/utils/heartbeat-monitor.ts`, unit-tested; `LAB:` local receiver, nobody watches it). Live: Alertmanager stopped → ALARM after 55 s (timeout 60 s), RECOVERED 53 s after start; `host.docker.internal` → host loopback confirmed.
- [ ] P1.4 Redis stopped + PATCH (`OutboxBacklogTooOld`), P1.5 errors/latency on `GET /v1/movies` (lock drill) — deferred (owner: drill waits).

Open at closure (pick up as separate tasks):

1. Not proven live: `HighErrorRatio`, `HighLatencyP99`, SLO fast/slow burn for the list, `OutboxBacklogTooOld`, `PgPoolWaiting`, `ExporterDown`; resolve timings of `PostgresDown`/Stale alerts; inhibition in a real outage; the new 503 mapping against a stopped PG. Deferred drills: P1.2 run 2 (PG down ≥ 8 min; check Alertmanager after the Stale alerts fire; `curl -i` a GET by id → 503 + `Retry-After`); P1.4 (Redis stopped + PATCH → `OutboxBacklogTooOld` after 120 s + `for: 2m`); P1.5 (low-rate k6 on `GET /v1/movies` + `LOCK TABLE movies IN ACCESS EXCLUSIVE MODE` 5–7 min → reads hit `lock_timeout` → 503 `RESOURCE_LOCKED`: which of `HighErrorRatio`, `HighLatencyP99`, SLO fast burn, `PgPoolWaiting` fire).
2. Watchdog with Prometheus stopped not run (expected ~4 min `endsAt` + receiver timeout ≈ 7 min).
3. pg's code-less `Connection terminated unexpectedly` (socket closed without a server message) still maps to 500 — add a message match only if seen live.
4. Overlap `HighErrorRatio`/`HighLatencyP99` vs SLO alerts still undecided (`observability.md` → Known limitations).
5. Alerts of other phases never seen firing live (P3 replication, P4 OOM, P5 messaging, P7 RAG, P10 Envoy) — listed in the inventory, owned by those phases' open items.
6. Kind workload must be stopped during host drills (found 2026-12-12: kind worker competes for `reviews.generate`/`documents.ingest`).

#### Status history (before the 2026-12-12 round)

**Status (2026-11-17).** Details, runbooks and drill log: `docs/progress/observability.md`.

- ✅ App metrics (cache, PG pool, outbox counters/histogram/backlog gauges + refresh timestamp); labelled counters pre-created at 0 so `increase()` sees the first event; `service` label `movies-api`.
- ✅ Compose stack (`observability/`), all 4 scrape targets UP (owner, 2026-11-17).
- ✅ 11 alert rules with severity + runbook; `promtool test rules` → SUCCESS (owner, 2026-11-17).
- ✅ Drill "Redis stopped": `RedisDown` fired after 62 s, `CacheErrors` after 300 s, `/readyz` stayed 200 with `redis=down`, no false 5xx alerts.
- ✅ Finding fixed: `PostgresDown` false positive = exporter pointed at a non-existent DB (`PG_EXPORTER_DATABASE`); resolved after fix.
- ✅ Drill "app stopped" (owner, 2026-11-19): `MoviesApiDown` firing ~70–75 s after stop, resolved ~10 s after restart, no other alerts. Not checked: Targets error text, no false alerts after restart, variants 1b (shutdown-delay 503 window) / 1c (`kill -STOP`).
- ✅ Finding fixed (2026-11-19): a PostgreSQL stop **crashed the app** (no `error` listener on pg pools). Fix + regression test; re-checked live with `pg_terminate_backend`. Drill log in `docs/progress/observability.md`.
- ⏳ Drills not done yet: Redis stopped + PATCH (`OutboxBacklogTooOld`), PostgreSQL stopped (`PostgresDown` real case; first choose the stop method — `brew services stop` ended in "unexpected postmaster exit", not a clean fast shutdown), `HighErrorRatio`/`HighLatencyP99` (better with P2 load).
- ✅ Grafana dashboard validated under traffic (`scripts/load-test.ts` + PATCHes, owner, 2026-11-17); evictions query and outbox `increase()` panel added afterwards (not yet re-checked).
- ✅ `promtool check config` SUCCESS (assistant, local promtool 3.15.0; rule-file glob is a container path, rules checked separately) and `amtool check-config` SUCCESS (owner, `prom/alertmanager:v0.28.1`: global, route, 1 receiver), 2026-11-17.
- ✅ SLOs for `GET /v1/movies` (availability 99.5%, latency 99% ≤ 250 ms, 30d) with multi-window burn-rate alerts (fast 14.4×/6×, slow 1×), recording rules, traffic guards; `promtool check rules` + `test rules` SUCCESS (assistant, local promtool 3.15.0, 2026-11-17). Not yet observed firing live.
- ✅ Label-cardinality review by code (2026-11-17): all labels bounded; fixed `route` taking the client's casing from `req.baseUrl` (`/V1/movies` escaped SLO/alerts), regression tests passed (owner). Live check (owner): 2437 series total, app labels clean; client-set `application_name` in postgres_exporter (pgAdmin includes connection IDs) noted and accepted.
- ✅ (2026-12-11, P3.6f) replica-lag alerts on byte metrics from the primary: `observability/prometheus/rules/postgres-replication.rules.yml`, fired and resolved live (`docs/progress/postgres.md` → P3.6f). History: **Correction (owner, 2026-11-17): a local replica of the movies DB exists.** **The app does not use it** (2026-11-19: read pool connects as `movies-api:primary` → `PG_REPLICA_*` unset); decide first whether it should (enables stale reads after PATCH). Still to check: replication type (streaming/logical) and how to scrape lag (no exporter targets the replica yet; `pg_stat_replication` on the primary vs `pg_last_xact_replay_timestamp()` on the replica).
- ⏸ Deferred (owner, 2026-11-17), to do later:
  - **Watchdog / dead-man's switch:** an always-firing alert routed to an external heartbeat receiver, so a dead Prometheus/Alertmanager pipeline is noticed (today nothing watches the monitoring itself).
  - **Inhibition rules** in Alertmanager: e.g. `PostgresDown` suppresses derived alerts (`HighErrorRatio`, SLO burn, `OutboxBacklogStale`); `MoviesApiDown` suppresses app-metric alerts. Prove with `amtool` + a drill.

**Why Prometheus/Grafana.** Metrics are cheap, aggregatable time series — the right tool to answer "is it healthy and how fast" and to fire alerts. Without them, Phases 2–5 have no way to show cause and effect.

**Prerequisites.** P0.

**Scope.**

- Prometheus scraping `/v1/metrics`; Grafana with provisioned dashboards (as code in repo).
- Application metrics: cache hits/misses, PG pool (total/idle/waiting), outbox processed/failed/dead-lettered counters, outbox backlog and oldest-pending age (gauge — measure query cost first), worker batch duration.
- Exporters: `postgres_exporter`, `redis_exporter` (RabbitMQ in P5).
- Alert rules + Alertmanager: high 5xx ratio, p99 latency over SLO, outbox backlog growing, any dead-lettered event, PG pool waiting > 0 sustained, Redis down, replica lag.
- Fix `service` default label.

**Exercises.**

- Define an SLO (e.g. 99% of `GET /v1/movies` < 200 ms over 30 days) and write a multi-window burn-rate alert.
- Stop Redis → watch cache-miss rate, latency (note the 1 s command timeout per request), and which alert fires.
- Pause the worker → watch outbox backlog alert; resume and watch it resolve.
- Label-cardinality review: prove no IDs/raw URLs appear as labels.

**Expected outcomes.** A RED dashboard for the API, USE dashboards for PG/Redis, alert rules each with a short runbook (what it means, first 3 checks).

**Verification.** `promtool check rules` and rule unit tests (`promtool test rules`); each alert triggered manually at least once and observed resolving.

---

### Phase 2 — Load testing and performance baseline (**closed with open items 2026-12-11**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-11): P2.0, P2.1, P2.2a–d, P2.8 done; P2.5 = P4.1; P2.3/P2.4 skipped, P2.6/P2.7 deferred.** Done: k6 open-model scenarios in TypeScript, `scripts/perf-window.ts` (server side per run); cached, cold-on-primary, Redis-down → replica and stalled-Redis paths all green at 1600 req/s with no saturation point (the laptop's load generator is the limit); p95 repeatable ±10% across 3 runs, p99 reported as ranges; 100 ms Redis reply timeout validated under load; alert thresholds reviewed against the baseline (no change). Report: `docs/perf/baseline.md` → "P2.8 report".

Open at closure (pick up as separate tasks): see `docs/perf/baseline.md` → P2.8 "Open at closure" — machine info not filled; b-cold event-loop stalls 36–157 ms unexplained; 146 Redis timeouts at the start of one P2.2c run; Redis-side p99 and between-session Redis-up tail drift; saturation point / per-pod capacity not measurable on one laptop; P2.3/P2.4 skipped, P2.6/P2.7 deferred, no k6 → Prometheus remote write.

#### Status at closure (current 2026-12-11; P2.2 plan approved 2026-12-11)

Done earlier (2026-11-22/23): P2.0 smoke, P2.1 cached 100–1600 req/s (no knee, k6 side only). P4.1 measured the version-bump miss storm (= P2.5) with `load/k6/version-bump.ts`.

Why now (from P3/P4 findings): a Redis outage or stall sends every list read to the replica (P4.3) and every miss to the primary (P3.6e); the 100 ms Redis reply timeout is unvalidated under load (P4 open item 3); b400 (P4.1) had an unexplained 380 ms stall.

Plan revision (2026-12-11): since P3.6 a miss with Redis up reads the **primary**; the replica serves list reads only when Redis fails → P2.2 split into a/b/c/d (table in `docs/perf/baseline.md` → P2.2). Results and analysis live in `baseline.md`.

#### Steps
- [x] P2.2-0 `scripts/perf-window.ts` (read-only Prometheus queries over a run's window → table row + k6 vs server counts, cache, pools, PG, Redis, event loop max, GC, heap); live-checked by the owner (counts agree within 0.8%).
- [x] P2.2a cold on the primary: 50–1600 req/s green, no knee (API ≤ 0.3 cores). Runs with 3000 VUs invalid: k6 memory (3.7 GB) → laptop swap → host-wide stalls every ~23 s (GC and RDB ruled out). VU sizing rule recorded.
- [x] P2.2b Redis stopped → replica (closed 2026-12-11, owner): cached pattern 800/1600 green, p99 1.5–1.7 ms (faster than with Redis up); cold pattern at 1600 green twice (p95 0.49/0.53, p99 5.8/9.9 ms, API ≤ 0.34 cores, read pool never waited). Redis-side half of the latency check moved to P2.2c (Redis-up cached p99 6.5 ms in the evening vs 13.7 at 13:31 vs 1.6 in Nov; `--latency-history`/`commandstats` to be captured during the P2.2c baseline).
- [x] P2.2c stalled Redis (`CLIENT PAUSE`) under load — P4 open item 3 (closed 2026-12-11): 3 s, ~24 s and 30 s (mid-run) stalls at 1600 req/s green — each stalled request one ~101 ms timeout + replica read, 0 wrong bodies, no reconnect, no second timeout wave after the pause, 0 false timeouts with Redis up. Finding: a key that expires during the stall gets ~180 concurrent refills from the primary right after it (≈ 114 ms drain window). Unexplained: 146 timeouts at run start.
- [x] P2.2d repeatability (closed 2026-12-11, owner runs): 3 valid runs at 1600 per condition; p95 within ±10% for a (edge: −9.9%, between sessions), b-cold, b-cached; p99 varies ×1.5–1.7 (report ranges). One b-cold run invalid (16 dropped after a 157 ms event-loop stall), re-run once → valid. b-cold has the largest event-loop stalls (36–157 ms), cause unknown.
- [x] P2.8 report (2026-12-11): `docs/perf/baseline.md` → "P2.8 report" — baseline at 1600 req/s per path, no saturation point found (test rig limit), capacity extrapolation (hypothesis), findings, alert thresholds reviewed (no change), open items. Owner decisions 2026-12-11: P2.3 and P2.4 skipped, P2.6/P2.7 deferred.

#### Owner decisions (2026-12-11)
- Confirmed by the owner 2026-12-11 (also skip P2.3): skip P2.4 (`PG_POOL_MAX` 2/10/50; the pool never queued in valid runs), defer P2.6 spike / P2.7 soak; P2.5 = P4.1.
- No climbing above 1600 req/s on this laptop: beyond it k6 is measured, not the API.
- VUs: rate × expected latency × 10–20 (600 for 1600 req/s), never thousands.

- P2.2c (2026-12-11, owner): `read-cached.ts` at 1600 + `CLIENT PAUSE` 3 s / 30 s ALL; WRITE mode and the limiter out of scope (head-of-line already proven in P4.3; no writes under read-only load). `read-cached.ts` checks the body (page of 20) to catch reply mix-ups.

**Closed with open items (owner, 2026-12-11)** — list "Open at closure" above.

#### Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-11)

##### Phase 2 — Load testing and performance baseline

**Why k6.** Scripted, versionable scenarios with thresholds (pass/fail in CI), ramping arrival-rate executors (open model — avoids coordinated omission of the current closed-loop script), and native Prometheus output. The existing `scripts/load-test.ts` stays as a minimal reference.

**Prerequisites.** P0 (working read path), P1 (to correlate client and server signals).

**Scope.** Scenarios: read-heavy (cached), cache-cold, mixed read/write (PATCH triggers invalidation), soak (1 h), spike. Seed script for realistic data volume — ✅ done early (2026-11-19): `scripts/seed-movies.sql`, 1M rows loaded into the app DB (`docs/progress/postgres.md`).

**Exercises.**

- Find the knee: increase arrival rate until p99 or errors break the SLO; identify which resource saturated first (event loop lag, PG pool, PG CPU, Redis).
- Compare `PG_POOL_MAX` 2 / 10 / 50 under the same load; explain the curve.
- Measure the effect of a list-version bump under load (all list keys become cold at once).

**Status (2026-11-22).** Owner decisions: open model only; no k6 → Prometheus remote write for now (summary JSON in `docs/perf/runs/` + PromQL on the server side); writes (P2.3+) only on rows the test creates and deletes, 1M seed untouched; first step P2.0–P2.2. Written in TypeScript (owner decision): `load/k6/{smoke,read-cached,read-cold}.ts`, `load/k6/lib/common.ts` (SLO thresholds on `phase:load` requests only, `dropped_iterations` = invalid run), own `load/k6/tsconfig.json` (`npm run k6:typecheck` = `tsc -p load/k6`, `@types/k6@2.3.1`), npm scripts `k6:smoke`/`k6:cached`/`k6:cold` (params after `--`), runbook + PromQL + empty result tables in `docs/perf/baseline.md`. k6 v2.4.0 installed; `k6 inspect` parses all scenarios. P2.0 smoke passed (owner, 2026-11-22, `docs/perf/runs/2026-11-22T18-07-55-311Z-smoke.json`). P2.1 cached 100–1600 req/s: all thresholds green, no knee, k6 side only (owner, 2026-11-23; table in `docs/perf/baseline.md`). Cached 3200+, P2.2 cold and P2.3–P2.8 deferred by the owner (2026-11-23) in favour of P5.

**Expected outcomes.** A baseline report (`docs/perf/baseline.md`): throughput, p50/p95/p99, saturation point, bottleneck with evidence. Capacity estimate per pod.

**Verification.** k6 thresholds; numbers repeatable within an agreed variance across 3 runs; server-side dashboards agree with client-side results.

---

### Phase 3 — PostgreSQL internals and performance (**closed with open items 2026-12-11**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-11): P3.1–P3.6 done** (block C done earlier, 2026-11-19). Done: outbox claim order matched to its partial index + retention of done rows (7 days, worker, metrics) (P3.1); keyset index swapped DESC → ASC online with `CREATE/DROP INDEX CONCURRENTLY` under insert load, 0 failed inserts, amcheck passed (P3.2/P3.3); statistics target, buffer cache and visibility map measured — no `SET STATISTICS`, no autovacuum tuning (P3.3); lost update vs `FOR UPDATE` and write skew vs SERIALIZABLE as integration tests (P3.4); row-lock drill → `lock_timeout` 500 ms, typed DB errors (503/504), readiness off the app pools, `application_name` per pool (P3.5); replica recon, stale-read drill, list cache filled from the primary (stale 71 s → 0), byte-based replication alerts proven live (P3.6). Details `docs/progress/postgres.md`.

Open at closure (pick up as separate tasks):

1. **Integration tests not re-run after the P3.6 changes** (replica config fix in `env.ts`, list consistency in `movies.service.ts`): owner, `npm run test:integration`.
2. **Unidentified process on pre-P3.5 code:** 7 sessions `movies-api:primary` on :5432 (hard-coded name of the old code; new API and worker visible separately) — hypothesis: kind pods (image older than P3.5) or a forgotten process. It has no `lock_timeout`.
3. **`max_slot_wal_keep_size = -1`** on the local primary: a dead standby's slot can fill the disk. Now alerted (`PostgresReplicationSlotInactive` / `…RetainingWal`), config not changed.
4. **P3.6f unverified details:** thresholds 64 MiB / 1 GiB are guesses; `slot_name` label of `pg_stat_replication_*` = walsender pid (not checked); exporter `pg_wal_lsn_diff` not compared with the drill's number directly (replay-based inferred from flush lag 0); standbys have no `application_name` in `primary_conninfo` (labels `walreceiver`); rules depend on the exporter's legacy server queries (`PostgresReplicationMetricsMissing` guards an upgrade).
5. **Miss burst on the primary after each list version bump** (consequence of P3.6e option B) not measured — P2.5 / P4 stampede work.
6. **Deferred:** PgBouncer (no P2 evidence of need), `shared_buffers` 1 GB experiment.
7. **Carried:** `deploy.sh` would apply the P3.2 expand + contract migrations back to back; CI runs no migrations; drill script labels "(R1, cache miss)" and its post-resume freshness summary date from run 1 (misleading after B).

#### Status at closure (current 2026-12-09 → 2026-12-11; plan approved 2026-12-09)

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

**Closed with open items (owner, 2026-12-11)** — list "Open at closure" above.

#### Owner decisions (2026-12-09)

- Plan and order below approved.
- Retention: processed/published outbox rows deleted after **7 days**; dead-lettered rows are **never** deleted automatically.
- `CREATE EXTENSION pgstattuple` in the local DB `nebula`: approved (P3.3).
- Two working local replicas exist (P3.6 runs; the app uses at most one via `PG_REPLICA_*`, currently unset).
- PgBouncer deferred: the phase plan requires P2 evidence of the need, there is none.
- TS migrations with `pgm.noTransaction()` allowed only for statements that cannot run in a transaction (P3.2). Extensions created with approval: `pgstattuple` (`nebula`, `movies_test`), `amcheck`, `pg_buffercache` (`nebula`).
- Keyset index switched to ASC `(created_at, id)`; no `SET STATISTICS`; no per-table autovacuum tuning; `shared_buffers` experiment optional (owner).
- P3.5: `lock_timeout` 500 ms on every app pool; DB conditions stay 5xx (error budget) but typed; readiness = PostgreSQL reachable, pool saturation = `PgPoolWaiting` alert.
- P3.6: list pages that will be cached are read from the primary (option B; A/C/D rejected, reasons in `postgres.md` → P3.6d/e); replica only when Redis is down and for the agent's `listMovieSummaries`. Lag alert must use bytes, not time.

#### Steps

| Step | Scope | Proof |
| --- | --- | --- |
| P3.1 Outbox health + retention | (a) size, dead tuples, autovacuum of both outbox tables; (b) `EXPLAIN` of the claim on a synthetic backlog in `movies_test` — cache-invalidation claims `ORDER BY id` over the `(available_at, id)` partial index (relay already matches its index) → fix the order if a Sort is proven (code only); (c) retention: batched delete of done rows older than 7 days, periodic task in the worker process, metrics; dead-lettered kept | `EXPLAIN (ANALYZE, BUFFERS)` before/after, `pg_stat_user_tables` before/after, integration test |
| P3.2 Online migration | retention index via `CREATE INDEX CONCURRENTLY` (needs a migration outside a transaction — check node-pg-migrate support for SQL files **before** writing the file: the hook forbids editing it afterwards) | writes to the outbox not blocked during the migration (k6 + `pg_locks`) |
| P3.3 Index bloat + statistics | `movies_created_at_id_idx` ~52% full: `DESC` vs `ASC`, `REINDEX CONCURRENTLY` on a copy; `n_distinct(created_at)` + `SET STATISTICS 1000`; `shared_buffers` vs working set | `pgstatindex.avg_leaf_density`, size, buffers |
| P3.4 Concurrency | (a) `SELECT … FOR UPDATE` vs ETag/`If-Match`; (b) write skew under Read Committed vs Serializable with bounded retry on `40001` (test-only tables) | integration tests (owner runs) |
| P3.5 Pool + locks | row lock held in psql + k6: `pg_stat_activity`/`wait_event`, `pg_pool_connections{state="waiting"}`, `statement_timeout` → HTTP status | drill output (owner) |
| P3.6 Replica lag | `pg_wal_replay_pause()` → PATCH → stale list read; decide which endpoints need `strong`; unblocks the P1 replica-lag alert | reproduced stale read (owner) |

Every psql / k6 / migration run is done by the owner (sandbox cannot reach local ports).

#### Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-09)

##### Phase 3 — PostgreSQL internals and performance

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

---

### Phase 4 — Redis caching, replication and failure behavior (**closed with open items 2026-12-11**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-11): P4.0–P4.5 done, P4.2 skipped by decision, P4.6 not started.** Done: recon (P4.0); version-bump miss storm measured — 0.07 duplicate PG queries per key per version, no stampede protection needed (P4.1/P4.2); slow Redis: node-redis 6.x `timeout` covered only the wait to be sent → `rejectInFlight` + 100 ms, list/PATCH/limiter bounded, fail-closed restored (P4.3); eviction resets the limiter → `noeviction` kept + `RedisRejectingWritesOOM` (P4.4); crash restored an old version key → new list version on every Redis `ready` (P4.5). Details `docs/progress/redis.md`.

Open at closure (pick up as separate tasks):

1. **P4.6 not started:** replica + Sentinel failover under load, `createSentinel`; would also show whether the P4.5 bump covers promotion of a lagging replica (expected, not proven).
2. **Head-of-line on one connection** (P4.3): a write-only stall (`CLIENT PAUSE WRITE`, what a failover does) blocks cache reads too; bounded by the 100 ms timeout, not isolated (separate connections for reads vs writes/limiter not built).
3. **100 ms timeout:** validated under load in P2.2c (2026-12-11, `docs/progress/redis.md` → Reply timeout under load): at 1600 req/s 0 false timeouts with Redis up, stalls up to 30 s cost one ~101 ms timeout per request, backlog drained with no second wave; a key expiring during the stall → ~180 refills on the primary. Still open: Redis p99 (only max/avg measured), limiter under load, no alert for stalls < 5 min, 146 timeouts at the start of one run unexplained; circuit breaker not built (not needed at this scale).
4. **Not exercised:** `allkeys-lru` (version key eviction); pass-through of uncached pages to the primary under `noeviction` at maxmemory (cache `SET` failures are only logged — no metric); `RedisRejectingWritesOOM` not seen firing live.
5. **Limiter state after a crash:** tokens spent after the last RDB save are refunded (≤ one bucket per client per crash) — accepted; AOF would be the stricter fix.
6. **Production note (P11.7 ElastiCache):** its default `volatile-lru` would silently reset the limiter — `noeviction` on the cluster or a separate limiter instance.
7. **Carried:** ~~`any` in `REDIS.get/set`~~ (fixed 2026-12-13: `unknown` + a stated cast in `movies.service.ts`); 2 unidentified node-redis clients (with P3's unidentified pre-P3.5 process — kind pods?); b400 run had 109 dropped iterations from an unexplained 380 ms stall; every write costs 2 list versions (outbox backstop).

#### Status at closure (current 2026-12-11; plan approved 2026-12-11)

Carried into P4 from P3: the list cache is filled from the primary (P3.6e, option B), so the miss burst after each `movies:list:version` bump now lands on the primary — not measured (stampede exercise below). Redis also backs the fail-closed rate limiter of the billable endpoints (P7.5).

Code as of the start (2026-12-11):
- List read = 2 sequential Redis round trips (`GET movies:list:version`, `GET` page); miss → PostgreSQL primary → `SET` with TTL 60–75 s. Every movie write bumps the version **twice** (immediate + outbox worker ~1 s later) → up to two miss bursts per write; orphaned pages live until their TTL.
- Command timeout 1000 ms, `disableOfflineQueue`: Redis down → instant error → PG fallback; Redis **slow** → up to 2 × 1 s before the fallback (not measured).
- Rate-limit buckets (`rl:{route}:…`) have `PEXPIRE`, the version key has no TTL. A missing bucket = a full bucket → **evicting a bucket silently opens the fail-closed limiter** (hypothesis, P4.4).
- Debt: `REDIS.get/set` use `any` without justification.

- **P4.0 done (owner, 2026-12-11):** Redis 8.10.3 standalone, `maxmemory 0` / `noeviction`, RDB default rules, AOF off, no replicas, `enable-debug-command no` (→ `CLIENT PAUSE` for P4.3); 4 node-redis clients (2 unidentified). Hypotheses for P4.4 (bucket eviction = limiter bypass under `volatile-*`; `noeviction` keeps fail-closed) and P4.5 (crash + RDB restore brings back an old version key → stale list after a successful write, ≤ TTL). Details `docs/progress/redis.md` → P4.0.

- **P4.1 done (owner runs, 2026-12-11):** `load/k6/version-bump.ts`, 400 req/s over 5 hot keys, PATCH every 10 s: 193 misses for 36 versions × 5 keys = 180 → ≈ 0.07 duplicate PG queries per key per version (predicted 0.25; miss window ≈ 0.9 ms); latency in the 2 s after a bump not worse (p99 7.1 vs 10.2 ms steady); every write = 2 versions (outbox backstop) = 2× misses; b400 had 109 dropped iterations from an unexplained 380 ms stall (steady window). Details `docs/progress/redis.md` → P4.1.

- **P4.2 skipped (owner, 2026-12-11, option A):** no measured need — 0.07 duplicate queries per key per version. Revisit when PG p99 under load grows (duplicates ≈ per-key rate × miss window). `any` in `REDIS.get/set` stays as debt.

- **P4.3 (2026-12-11) — finding before the drill:** node-redis 6.4.0 `commandOptions.timeout` applies only while a command waits to be **sent**; once written it has no timer unless `rejectInFlight: true` (experimental; `commands-queue.d.ts`). With `disableOfflineQueue` + a healthy socket every command is written at once → the 1 s timeout in `redis.ts` never fires against a slow Redis. Drill `scripts/p4-redis-pause-drill.sh` (`CLIENT PAUSE`, modes ALL/WRITE) written; prediction in its header.

- **P4.3 drill (owner, 2026-12-11):** `CLIENT PAUSE 3000 ALL`: list reads 3 061 ms (from cache, no PG fallback), PATCH 2 807 ms after commit, rag/answer 3 770 ms → **200** (limiter waited, no 503), cache `error` +0; WRITE: misses, PATCH, rag/answer held. **Fix (owner chose A, 2026-12-11):** `rejectInFlight: true` + timeout 1000 → 100 ms in `redis.ts`; `redis.test.ts` (options + stalling fake server; the latter needs port binding → owner). Circuit breaker deferred until the re-run shows server-side pile-up harm.

- **P4.3 done (owner, 2026-12-11):** `redis.test.ts` passed; drill re-run: list during a stall 3 061 → 103 ms (replica, cache `error` counted), PATCH 2 807 → 117 ms, rag/answer 200 after 3.8 s → **503 in 111 ms**. Finding: one node-redis connection for reads, writes and the limiter → a write-only stall (`CLIENT PAUSE WRITE`, what a failover does) blocks reads head-of-line; the fix bounds it, separate connections would isolate it (decide with P4.6). Details `redis.md` → P4.3.

- **P4.4 drill (owner, 2026-12-11):** `volatile-lru` at maxmemory evicted both `rag_answer` buckets (and the page) in ~90 ms → next POST `RateLimit-Remaining 9` (was 2): **limiter silently reset (fail-open)**; `noeviction` → filler OOM, buckets kept, POST **503 `RATE_LIMIT_UNAVAILABLE`** (fail-closed). Version key survives `volatile-*`. Drill refuses to start unless `maxmemory 0` (a killed run could leave a limit behind). Options A (one instance, `noeviction` + OOM alert) / B (separate limiter instance) / C (rejected) in `redis.md` → P4.4.

- **P4.4 done (owner chose A, 2026-12-11):** `noeviction` stays; alert `RedisRejectingWritesOOM` on `redis_errors_total{err="OOM"}` with a new-series clause (promtool + negative check). ElastiCache note: default `volatile-lru` would reset the limiter.

- **P4.5 (2026-12-11):** drill `scripts/p4-redis-restart-drill.sh` (`MODE=crash` = `kill -9`, `MODE=graceful` = `SHUTDOWN SAVE`; launchd `KeepAlive` restarts Redis) written; prediction in its header: crash restores the snapshot's version key + page → pre-write list after a successful PATCH for the rest of the page TTL, spent limiter tokens refunded; graceful → fresh.

- **P4.5 drill (owner, 2026-12-11):** crash → version key + page restored from RDB → list stale **61.5 s** after a successful PATCH, limiter tokens refunded (Remaining 9); graceful → fresh, Remaining 4; Redis back in 0.6 s. **Fix (owner chose C):** new list version on every Redis `ready` (`redis.ts`, `redis-reconnect.test.ts` + negative check). Limiter refund accepted (bounded).

- **P4.5 done (owner re-run, 2026-12-11):** crash → new version key already in place right after the restart, list fresh from the first read (was stale 61.5 s), Remaining 9 (refund accepted).

**Closed with open items (owner, 2026-12-11)** — list "Open at closure" above.

#### Owner decisions (2026-12-11)

- Plan and order below approved. P4.6 (replica + Sentinel) decided after P4.3–P4.5 (new infra, separate approval).
- P4.2 only if P4.1 shows the need or as a deliberate exercise; variant chosen by the owner from P4.1 numbers (recommendation: in-process single-flight; SWR would undo P3.6 freshness). Remove `any` in `REDIS.get/set` together with P4.2.

#### Steps

| Step | Scope | Proof |
| --- | --- | --- |
| P4.0 Recon | read-only `scripts/p4-redis-recon.sh`: version, `maxmemory` + policy, persistence, replication, key census by prefix, memory per key, evicted/expired, clients | script output (owner) |
| P4.1 Version-bump miss storm (= P2.5) | k6: constant reads over a few hot pages + periodic PATCH; misses per bump, p99/max around the bump, PG load. Prediction: few duplicate misses per key at 400 req/s and 2–5 ms PG — compute at which PG latency it matters | k6 summary, `cache_requests_total{result="miss"}` per window |
| P4.2 Stampede protection (conditional) | single-flight vs distributed lock vs SWR | integration test (N parallel misses → 1 PG query), P4.1 re-run |
| P4.3 Redis slow / down | `CLIENT PAUSE` (slow) → prediction: list +1–2 s, limited POSTs 503; down → all list reads on the replica (= cold load, P2.2 unmeasured); shorter cache timeout vs circuit breaker | drill (owner), latency before/after |
| P4.4 Memory + eviction | orphaned keys per version × TTL; policies vs one Redis for cache + version key + limiter; temporary `CONFIG SET maxmemory` drill (reverted) | evictions, which keys went, limiter bypass yes/no |
| P4.5 Persistence | what a restart loses: cache (fine), version key (full miss storm), limiter buckets (limit reset) | restart drill + decision |
| P4.6 Replica + Sentinel | only Redis SPOF for the fail-closed limiter justifies it | separate approval |

Every redis-cli / k6 run is done by the owner (sandbox cannot reach local ports).

#### Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-11)

##### Phase 4 — Redis caching, replication and failure behavior

**Why.** Caching changes both latency and failure modes. The current design (versioned keys + TTL) is correct but has known costs: orphaned keys after version bump, simultaneous cold misses, 1 s timeout on every request when Redis is slow.

**Prerequisites.** P1, P2.

**Exercises.**

- Cache stampede after version bump: measure PG QPS spike; implement and compare single-flight (in-process), distributed lock, or stale-while-revalidate. Measure each.
- Memory: `maxmemory` + `allkeys-lru` vs `volatile-ttl`; measure orphaned versioned keys and evictions.
- Failure: Redis down / slow (latency injection) — confirm PG fallback, measure added latency; evaluate a circuit breaker vs shorter command timeout.
- Persistence: RDB vs AOF trade-offs for a cache (why persistence may be unnecessary here).
- Replication + Sentinel failover during a load test; client behavior on failover.
- Benchmark: `redis-benchmark` and hit-ratio vs TTL.

**Expected outcomes.** Cache hit ratio and stampede behavior documented with numbers; a chosen stampede strategy with tests.

**Verification.** Integration tests for fallback paths; load-test comparison; Redis exporter dashboards.

---

### Phase 5 — RabbitMQ messaging and workers (**done 2026-11-27**, live drills unverified; moved back from `current-phase.md`)

_Implementation, guarantees, failure modes, verification and open items: `docs/progress/messaging.md`._

#### Steps (branch `p5-rabbitmq`, merged in PR #1 `32f2b53`)

- [x] P5.0 broker + Prometheus scrape + optional `RABBITMQ_URL` + recovering connection (`41eef19`)
- [x] P5.1 migration `review_jobs` + `message_outbox` (`dd57434`)
- [x] P5.2 API: 202 + job, `GET /v1/review-jobs/:id` (`4cf17fb`); Gemini stubbed at all call sites (`57d7b59`)
- [x] P5.3 outbox relay (worker process, publisher confirms) (`00f90a8`); live publish path verified by the owner 2026-11-25
- [x] P5.4 consumer + topology (`77f976d`); review findings 2–6 fixed, 1 documented (LAB) + manual SQL + DLQ alert. Live run not done (unverified)
- [x] P5.4b reconciliation of stuck review jobs — implemented 2026-12-13 (owner-approved; `docs/progress/messaging.md` → P5.4b); integration tests and live drill open
- [x] P5.5 metrics / alerts / dashboard (`d460ca0`, `30d4838`). 5.5f drills skipped by the owner (unverified)
- [x] P5.6 graceful shutdown (`7f51ae6`): consumer drain, attempt refund. Live SIGTERM exercise not run (unverified)
- [ ] P5.7 exercises — skipped by the owner 2026-11-27 (open item)
- [x] P5.8 `docs/progress/messaging.md` (summary, guarantees, failure modes, verified vs not, open items)

#### Live drills round (opened 2026-12-12, **paused by the owner 2026-12-12** before any drill ran; P12 auth took priority — moved back from `current-phase.md`)

Goal: turn the P5 "not verified" list into recorded live evidence. Record results in `docs/progress/messaging.md`. No code changes planned; findings become separate approved tasks.

Prerequisite: kind workload stopped (its `movies-worker` is a second consumer on `reviews.generate`). Check: `rabbitmqctl list_queues -p / name consumers | grep reviews.generate` → 1 while the host worker runs. Host: `npm run dev`, Prometheus/Alertmanager up, `node scripts/watch-alerts.ts` for the alert drills. **After P12:** review POST needs a session (viewer) and movie PATCH an admin session — log in first.

- [ ] **D1 SIGTERM drain (P5.6)** — A: `REVIEW_GENERATOR=fake REVIEW_FAKE_LATENCY_MS=10000`, POST review, Ctrl+C within ~5 s → drained, `aborted false`, job `succeeded`. B: latency 60000, Ctrl+C after ~3 s → after 25 s `shutdown_released`, `aborted true`, job `queued` with attempts 0; restart (stub) → `succeeded`, attempts 1. Commands: `messaging.md` → P5.6 "Live exercise". ~2 min.
- [ ] **D2 worker stopped + superseded (5.5f, P5.4)** — stop the worker; POST review for movie X, then PATCH X; POST review for movie Y. Expect `WorkerDown` (~75 s), `ReviewConsumersMissing` firing in Prometheus but suppressed by `WorkerDown` in Alertmanager (first real inhibition proof). Start the worker → X's job `superseded`, Y's `succeeded`; alerts resolve. ~3 min.
- [ ] **D3 broker stopped (5.5f, P5.7c)** — stop RabbitMQ; POST 3 reviews → 202, rows wait in `message_outbox`; `RabbitMqDown` (~75 s); worker reconnects. Start RabbitMQ → all 3 published and `succeeded`, no lost or duplicate jobs. ~3 min.
- [ ] **D4 crash before ack (P5.7a)** — latency 30000, POST review, `kill -9` the worker mid-generation; restart (stub) → redelivery, `lease_busy` until the 120 s lease expires, then takeover → `succeeded`, attempts 2. ~3 min.
- [ ] **D5 (optional) poison → DLQ (P5.7b, P5.4)** — `REVIEW_FAKE_FAILURE_RATE=1`: retry tiers 10s/30s/2m/5m → after 5 attempts job `failed`, message in `reviews.generate.dlq`, `ReviewDeadLetterQueueNotEmpty` fires. ~8 min passive.
- [ ] **Closure** — `messaging.md`, this section, roadmap, `implementation-status.md`, `CLAUDE.md` if needed.

Not in this round: P5.4b reconciliation (code, plan first), P5.7d/e prefetch and throughput, pre-Gemini items.

#### Phase plan (moved verbatim from `docs/learning-roadmap.md`, 2026-11-23)


**Why RabbitMQ, and why not before.** Today the outbox worker polls PostgreSQL and acts in-process — fine for one consumer. A broker becomes justified when there are **multiple independent consumers** or **slow, rate-limited work**. Concrete use cases here:

1. Domain events (`movie.updated`, `movie.deleted`) fanned out to cache invalidation and future consumers.
2. **Document ingestion for RAG**: embedding is slow, billable and rate-limited → a queue with prefetch, retries and DLQ is a natural fit.
3. **Movie review generation (Gemini)**: slow, billable, rate-limited → `202` + job, prefetch as rate limit, DLX on 503, idempotent regeneration (owner decision, 2026-11-19).

**Prerequisites.** P0, P1 (P3 helpful for outbox internals).

**Scope.**

- Outbox **relay**: claims outbox rows (existing SKIP LOCKED + lease) and publishes with **publisher confirms**; marks rows only after confirm. Outbox stays — it provides atomicity with the DB write.
- Topic exchange, quorum queues, DLX with retry queues (TTL-based delays), bounded attempts.
- Consumers in a separate worker process (split from API); manual ack; idempotency via a processed-message table or naturally idempotent handlers.
- RabbitMQ exporter/metrics: queue depth, unacked, publish/ack rates, redeliveries.
- Graceful shutdown for consumers (stop consuming, finish in-flight, ack/nack, close channel).

**Exercises.**

- Kill the broker mid-publish → verify no lost events (outbox retains them).
- Crash the consumer before ack → observe redelivery; prove the handler is idempotent.
- Poison message → ends in DLQ after N attempts; alert fires.
- Prefetch 1 vs 50: throughput and fairness.
- Throughput test: messages/s vs queue type and payload size.

**Expected outcomes.** At-least-once delivery proven end to end; worker deployable separately.

**Verification.** Integration tests with a real broker; chaos exercises with recorded results; dashboards + alerts (queue depth, DLQ > 0, consumer count = 0).

**Plan and decisions (2026-11-23, updated 2026-11-25; P5.0–P5.3 done, P5.4 implemented and uncommitted, P5.5+ not started — status in `docs/progress/messaging.md`).** Owner decisions: `amqplib` directly (`amqplib@2.4.1`, ships its own types; `@types/amqplib` removed by the owner); reconnect = amqplib built-in recovery (assistant, 2026-11-23: replaces a hand-written loop, same intent); **no live Gemini** — business logic only, generator mocked in tests; synchronous review **replaced** by `202` + job; new `message_outbox` table for broker events, `cache_invalidation_outbox` untouched; dev-only fake generator (`REVIEW_GENERATOR=fake`, configurable latency / 503 share, `// LAB:`) for manual runs and exercises; relay runs in the worker process (API never connects to the broker); RabbitMQ **local via Homebrew** (not compose), optionally a 2–3 node local cluster for quorum queues.
Flow: `POST /v1/movies/:id/review` → one `PG.transaction` inserts `review_jobs` (queued, `movie_version`) + `message_outbox` (`review.requested`) → `202` + `Location: /v1/review-jobs/:id` (existing active/succeeded job for the same version is returned, no new one). Worker: relay (ConfirmChannel, mark published after confirm, SKIP LOCKED + lease) and consumer (`reviews.generate` quorum queue, prefetch, manual ack; job already done → ack; `movie.version` changed → `superseded`, no billable call; transient error → TTL retry queue with attempt header; permanent / exhausted → `failed` + DLX → DLQ). `GET /v1/review-jobs/:id` returns status and result.
Steps: P5.0 broker (brew) + Prometheus scrape (:15692) + optional `RABBITMQ_URL` config + connection with reconnect/backoff → P5.1 migration (`review_jobs`, `message_outbox`, partial unique index on `(movie_id, movie_version)` for queued/running/succeeded) → P5.2 API (202, GET job) → P5.3 relay → P5.4 consumer + topology → P5.5 metrics/alerts/dashboard → P5.6 graceful shutdown → P5.7 exercises with the fake generator → P5.8 `docs/progress/messaging.md`. Accepted failure mode: crash between Gemini and saving the result → regenerated after lease expiry (billable duplicate).
Fixed by P5.1–P5.2 for the next steps: message `review.requested` = `{ schemaVersion: 1, jobId, movieId, movieVersion }` (`src/modules/reviews/review-messages.ts`); relay claims `message_outbox` ordered by `(available_at, id)` (matches the pending index) and sends `message_id` as AMQP messageId; consumer acks a message whose job no longer exists (movie deleted → cascade); DB `attempts` are authoritative over AMQP headers; no lease sweeper (redelivery takes over an expired `running` lease). Fixed by P5.3 for the next steps (2026-11-23): exchange `movies.events` (topic, durable; `src/messaging/topology.ts`); messages are persistent, `mandatory`, `messageId` = outbox `message_id`, `type` = routing key, `contentType: application/json`; until a queue is bound every message is returned → retried → dead-lettered after 20 attempts (re-queue after P5.4); consumer topology goes into the worker's recovery `setup` next to `PublishChannel.open`; worker logger/`/metrics` in P5.5. Fixed by P5.4 (owner, 2026-11-25; details `messaging.md` → P5.4): quorum `reviews.generate` (delivery-limit 10) + DLX `movies.dlx` → `reviews.generate.dlq`; per-delay TTL retry queues 10s/30s/2m/5m (at-least-once dead-lettering); prefetch 4, max 5 attempts, lease 120 s, deadline 90 s; retry = confirmed copy then ack, `nack(requeue=true)` only as a paused fallback (not counted by delivery-limit on 4.x); env `REVIEW_GENERATOR=stub|fake` (+ `REVIEW_FAKE_LATENCY_MS`, `REVIEW_FAKE_FAILURE_RATE`); broker int tests in vhost `movies_test`; double retry layers (3 in-process × 5) kept until real Gemini is enabled. Open: optional `Retry-After` on 202; webhook/SSE only if a real push client appears (client polls today).

---

### Phase 6 — Distributed tracing and centralized logging (**closed with open items 2026-12-01**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-01): moved on to P7 with the items below open.** Done: one trace API → outbox → broker → worker incl. retries (6.0–6.2), `trace_id`/`span_id` in pino (6.3), span data safety + regression probe (6.4), automated e2e check `npm run verify:trace` (6.5a), logs in local Elasticsearch correlated by `trace_id` (6B.0–6B.1), retention ILM `movies-logs` + own data stream config (6B.2 steps 0–3). Details: `docs/progress/tracing.md`.

Open at closure (none blocks P7; pick up as separate tasks):

1. **Closed 2026-12-12 (owner run): 6B.2 step 4 verified live** — `logs-movies.otel-default` on ILM `movies-logs`, `attributes.service` 0 hits, environment only as resource attribute, old stream 0 new docs, one trace API (review POST) + worker (`Review generated`) in ES and Tempo, `send_failed` series absent; findings: kind worker competes with the host worker for `reviews.generate`/`documents.ingest` (2 consumers), startup Redis log lines carry a `trace_id` — `tracing.md` → 6B.2 "Step 4 results". Update 2026-12-11: risk retired — `otelcol validate` exit 0 (owner) and the collector has been running on this config since 2026-12-11 07:59 UTC (created after `c806dce`, 0 restarts). Original note: **Risk — 6B.2 step 3 unvalidated:** collector config `c806dce` (`resource/logs-dataset`, `transform/logs-dedup` OTTL) was committed without `otelcol validate` and without a live run. Invalid OTTL stops the whole collector on the next recreate → **traces to Tempo stop as well**. First action before relying on traces/logs: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`; rollback = `git revert c806dce` + `up -d --force-recreate otel-collector`. Live check (new stream `logs-movies.otel-default` on `movies-logs`, de-duplicated attributes, `trace_id` correlation): commands in `tracing.md` → 6B.2 step 4.
2. ~~`otelcol_exporter_send_failed_log_records` after the ES rollover not checked.~~ Answered 2026-12-12 by step 4: 23 records into a write index created after the rollover, no `send_failed` series.
3. 6B.3 Kibana data view, saved searches, error dashboard (ndjson export) — not started.
4. 6B.4 incident drill (alert → Grafana → trace → logs by `trace_id`) + runbook — not started. This was the phase's main exercise; the Expected outcome "every log line is searchable and correlatable" is shown by 6B.1, the drill is not.
5. Verification criterion "overhead numbers recorded" not met: 6.5b closed without numbers (owner). 6.5c tail sampling and 6B.5 dual-export traces (both optional) not started.
6. Not re-verified: 6.4 config in Tempo (live); `npm run test:integration` since the 6.2 fixes; `src/routes` HTTP tests.
7. Housekeeping (owner): old data stream `logs-generic.otel-default` stops receiving after step 3 (its empty write index is likely never rolled over → not deleted by ILM; `DELETE _data_stream/…` is an owner decision); `logs-keycheck.otel-default` deletion; two k6 files in `docs/perf/runs/`; branch `p6-tracing` not merged to `master` yet.
8. Carried-over known issues: `docs/session-log.md` → Known issues (silent SDK drops without `OTEL_LOG_LEVEL`, unsanitized upstream messages in spans, `redis-connect` root trace, `req.remoteAddress` in logs, collector-down failure mode, …).
9. Scope items not done: manual spans for the cache lookup and the RAG stages (embed / search / generate; no `withSpan` in `src/modules/rag` at closure) → RAG spans carried into P7.

**Status at closure** (branch `p6-tracing`, from `master` `f37747f`):

Plan approved by the owner 2026-11-27 (details, findings, verification: `docs/progress/tracing.md`).

- [x] **6.0 spike.** `src/instrumentation.ts` (`node --import`, off unless `OTEL_TRACES_EXPORTER` is set; sync `module.registerHooks()` via `import-in-the-middle/register-hooks.mjs`) + `src/types/import-in-the-middle.d.ts`; committed on `p6-tracing`. Live run 2026-11-28 (owner): HTTP/express/pg/redis spans in the API; amqplib publish → process in one worker trace (amqplib propagates through headers itself). Findings: `tracing.md` → 6.0
- [x] 6.1 OTel Collector 0.166 + Tempo 3.1.1 in `observability/compose.yml`, Grafana datasource, Prometheus job `otel-collector`; OTLP via env (`npm run dev:otel` / `worker:otel`); `shutdownTracing` flush on shutdown; resource without `process.command_args` / `process.owner`; OTLP metrics/logs and pino log sending off by default; exit on flush timeout; direct dep `import-in-the-middle` (exporter stays transitive, owner 2026-11-28). Committed `c4b55cf`. Verified live 2026-11-28 (owner), post-review fixes re-run live the same day. Details `tracing.md` → 6.1
- [x] 6.2 context through the outbox: migration `message_outbox.trace_context jsonb NULL` (+ CHECK object `NOT VALID`), written in the POST transaction (whitelist `traceparent`/`tracestate`, no baggage); relay publishes in the restored context (amqplib instrumentation injects headers); retry copies keep the trace without code (retry publish runs inside the `process` span); manual spans `outbox relay batch` (root + links), `review delivery` / `claim` / `generate` / `retry`; amqplib `consumeTimeoutMs` 150 s. Unit + integration (owner) + live run (owner) 2026-11-28. Details `tracing.md` → 6.2
- [x] 6.3 `trace_id`/`span_id`/`trace_flags` in pino: own `mixin` (`traceLogFields`, `@opentelemetry/api` only) in `logger.ts`, `instrumentation-pino` `disableLogCorrelation` (owner, 2026-11-28: own mixin — testable, no dependency on ESM patching); `requestId` not propagated to the worker, `trace_id` is the join key (owner, 2026-11-28). Unit tests + offline probe 2026-11-28; live check done 2026-12-01 (owner: `verify:trace`, and in ES via 6B.1). Details `tracing.md` → 6.3
- [x] 6.4 span data safety + noise (config in `instrumentation.ts`): leak found and fixed — JSON `SyntaxError` with the request body in span events (express middleware layers ignored, `instrumentation-router` off: Express 5 was traced twice); probes/scrapes untraced (`isUntracedRequest`); pg/redis `requireParentSpan`; pg `enhancedDatabaseReporting: false` pinned; SQL audit clean; keys only in headers (not captured). Owner 2026-11-28: `withSpan` keeps exception messages (same as logs/`last_error`); cache-invalidation worker untraced (accepted). Unit + offline probes 2026-11-28; `backend-reviewer` 2026-12-01 (no blockers; probe committed as `scripts/probe-span-safety.ts`, catches 4 config mutations; pg status message / request-handler exception documented as LAB caveats); live check pending (owner). Details `tracing.md` → 6.4
- [ ] **6.5 — 6.5a done 2026-12-01 (owner run: sampled + unsampled pass, mutation caught); 6.5b: one k6 run, mode unknown, overhead not measured — closed as is (owner); 6.5c tail sampling not started — owner chose 6B first (2026-12-01), 6.5c stays an optional exercise (separate approval)** (`npm run verify:trace` [`-- --unsampled`]: two real processes, OTLP JSON into an in-script receiver instead of a Vitest in-memory exporter — auto-instrumentation doesn't apply under Vitest; details `tracing.md` → 6.5). Original wording: in-memory exporter test (one `trace_id` POST → outbox → publish → consume; `trace_id` in API and worker logs, `x-request-id` with it in the API log — `requestId` is not propagated, owner 2026-11-28); owner exercises: sampling 100% vs 10% under k6, tail sampling in the collector
- [ ] **6B — 6B.0–6B.2 done (step 4 on 2026-12-12), 6B.3–6B.5 not done at closure; details `tracing.md` → 6B.** Plan approved 2026-12-01:
  - [x] 6B.0 discovery (ES 9.5.5 `basic`, `logs-otel@template`, ILM `logs` without delete, cert SANs, least-privilege API key)
  - [x] 6B.1 shipping (`e46b265`): logs in `logs-generic.otel-default`, API + worker lines correlated by `trace_id` (owner live run)
  - [x] **6B.2 mappings/retention/noise — steps 0–4 done (step 3 validated 2026-12-11, step 4 live 2026-12-12, owner; text below is the status at closure).** Done: `/v1/metrics` out of the access log (`0318b13`); steps 0–1 (owner, 2026-12-01: `attributes.req`/`res` already `flattened` by the built-in template → no explosion, no mapping override needed). Step 2 run by the owner 2026-12-01 (`observability/elasticsearch/logs-setup.console`: ILM `movies-logs` + `logs-otel@custom`, retention only; both backing indices on `movies-logs`). Step 3 committed `c806dce` (collector: dataset `movies` → `logs-movies.otel-default`, `service`/`environment` de-duplicated), **not validated** (`otelcol validate`) and not verified live; `send_failed` after the rollover not checked
  - [ ] 6B.3 Kibana data view, saved searches, error dashboard (ndjson export) · [ ] 6B.4 incident drill + runbook · [ ] 6B.5 (optional) dual-export traces
  - Original scope: centralized logs in the owner's local **Elasticsearch/Kibana 9.5.5** (native, not compose): pino → OTLP logs → Collector → `elasticsearch` exporter → `logs-*` data stream; TLS via mounted `http_ca.crt` + `server_name_override: localhost`; least-privilege API key in `observability/.env`; `@custom` mappings, ILM, saved searches, error dashboard. Separate plan after 6.3

Decisions (owner, 2026-11-27): backend **Tempo** (Grafana already present; exemplars; drill in one UI); **OTel Collector** between app and backends; trace context in a new **outbox column** (message contract unchanged); **parent-child** (one trace API → worker incl. retries; span links = production alternative); OTel packages used directly become direct deps; commits after 6.0, 6.1, 6.2, 6.3–6.5; logs backend = local ES/Kibana. Dual-export traces to ES as well (owner, 2026-11-28): yes, as a 6B exercise (Tempo stays the primary trace backend). Owner, 2026-12-01: `npm run verify:trace` script added; 6.5b closed without overhead numbers; 6B before 6.5c; log shipping path A (SDK → OTLP → Collector → ES; `filelog` agent left for P9); Prometheus scrapes removed from the access log in `app.ts` (not in the collector).

**Why OpenTelemetry.** Once a request crosses API → PG/Redis → outbox → RabbitMQ → worker (and later RAG → Qdrant → Gemini), metrics say _that_ it is slow, traces say _where_. OTel is vendor-neutral; packages are already installed but not initialized.

**Why Elasticsearch/Kibana.** Full-text and structured search over logs across all processes, correlated by `requestId`/`trace_id`. Metrics and traces are sampled/aggregated; logs carry the specific error details.

**Prerequisites.** P1 and P5 — owner decision (2026-11-17): tracing and centralized logs start only after RabbitMQ exists; phases are done in order.

**Scope.**

- OTel SDK initialized before app imports (`--import`), auto-instrumentation for http/express/pg/redis; manual spans for outbox claim, cache lookup, RAG stages.
- Context propagation through RabbitMQ message headers (manual inject/extract) — the key learning point.
- OTel Collector → tracing backend (Jaeger or Tempo; choose at phase start). Sampling strategy (head vs tail).
- `trace_id`/`span_id` in pino logs (`@opentelemetry/instrumentation-pino`, already installed).
- Log shipping: stdout → Fluent Bit or OTel Collector → Elasticsearch; index template with explicit mappings (avoid mapping explosion), ILM retention.
- Kibana: Discover saved searches, error dashboard.

**Exercises.**

- Incident drill: alert fires (P1) → Grafana → exemplar/trace → logs in Kibana by `trace_id` → root cause. Write it up as a runbook.
- Measure tracing overhead under load (P2 scenario) with sampling 100% vs 10%.
- Verify no secrets, prompts or document bodies appear in logs/spans.

**Expected outcomes.** One trace spans API → broker → worker; every log line is searchable and correlatable.

**Verification.** Automated check that a request's `x-request-id` and `trace_id` appear in logs of both API and worker; overhead numbers recorded.

---

### Phase 7 — RAG in production (**closed with open items 2026-12-03**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-03): all planned steps P7.1–P7.6 done; exercises and live drills not run.** Done: RAG endpoints with deadlines, typed errors, stage metrics and delimiter hardening (D0–D6, earlier); RAG stage spans (P7.1); embedding provider switch, Ollama `nomic-embed-text` by default (P7.2); retrieval eval with golden set, chunking 800/120/100 and per-profile `minScore` applied (P7.3); Redis token-bucket rate limiting on the billable endpoints, k6-proved (P7.5); fault client, `rag_*`/rate-limit alerts, answer SLO, Grafana row, promtool-tested (P7.6); queue ingestion with deterministic point IDs, live run by the owner (P7.4); Ollama contention measured. Details: `docs/progress/rag.md`, `docs/perf/baseline.md` → P7.5 / P7.6 / P7.4.

Open at closure (pick up as separate tasks):

1. **P7.6 drills not run** (`npm run k6:rag -- -e MODE=healthy|flaky|storm|deadline|cancel`): no passing `healthy` run, no RAG/rate-limit alert or answer-SLO burn alert seen firing live; Grafana RAG row rendering not confirmed; runbook review after drills. Hypotheses to confirm there: a deadline ends generation as `cancelled` (only the SLO sees 504s); 499s never reach `http_requests_total` (`rag.md` #13) → client cancellations invisible to HTTP metrics and the SLO; the deadline drill trips no SLO alert in 5 m (traffic guard).
2. **Phase exercises not run:** chunk size → re-index (via the queue) → re-run eval (the offline P7.3 sweep chose the parameters, the re-index path was not exercised); Gemini 503 storm; cancellation under load (= drills in item 1).
3. Ollama contention: re-run with the fixed overlap loop not done (first run's control 72% < 80%); ingestion embed concurrency bounded to 2 per document 2026-12-13 (owner-approved, `67e2d65`; valid re-run the same day: contention p95 911 → 106 ms, 100% overlap, 0 × 504; `baseline.md` → P7.4); not measured at higher search rates, larger documents or on `/v1/rag/answer`.
4. Deferred by the owner: per-request token budget (P7.5 D4; revisit with real model calls).
5. Hypotheses / reviews: `minScore` 0.65 for nomic (Gemini profile 0 = unmeasured); golden set not reviewed by the owner (`rag.md` #21).
6. Not verified: HTTP route tests (`src/routes`) since P7.4; payload index on `documentId` actually created in the live collection; broker integration test for the `documents.ingest` topology (written 2026-12-13: `src/messaging/document-topology.int.test.ts` — routing + isolation from reviews, DLQ rejected/delivery-limit, retry TTL, `QueueConsumer` retry publish; not run yet, owner); no Grafana panels for ingestion; `.env.example` entries for the `RATE_LIMIT_*` / `RAG_*` vars (owner, not checked by the assistant — the sandbox can't read it).
7. Housekeeping: 5 random-ID points from `scripts/test-qdrant-upsert.ts` in `technical_documents_nomic`; `documents.version` of the corpus ≈ 15 from the `--force` loop (harmless); branch `p7-rag` (on top of `p6-tracing`) not merged to `master`.
8. Verification criterion "opt-in integration run against real services (billable)" not met by design: no live Gemini (owner, 2026-11-22); Gemini paths verified with mocks only. Answer quality (faithfulness, LLM-judge) → P8.

**Status at closure** (branch `p7-rag`):

Already done before the phase became current (block D, 2026-11-22; details `docs/progress/rag.md`):

- [x] Endpoints `POST /v1/knowledge-base/search`, `POST /v1/rag/answer`: Zod (question ≤ 1000 chars, `limit` ≤ 20), request-scoped `AbortSignal` (client disconnect + deadline + shutdown), typed errors → 400/499/502/503/504
- [x] Per-stage metrics (embed, search, generate latency; tokens; skipped generations; retries)
- [x] Prompt-injection hardening of the prompt blocks (structural, D6)
- [x] Synchronous review (D4) → replaced by the async review in P5

Open (phase scope + `rag.md` → Known issues / Not implemented):

- [x] **Retrieval evaluation** (P7.3, 2026-12-02): golden set → expected documents; recall@k, MRR; `minScore` per embedding profile (nomic 0.65) and chunking defaults (800/120/min 100) applied; eval reports in `docs/eval/runs/`
- [x] **Ingestion via queue** (P7.4, 2026-12-03): idempotent upserts (deterministic point IDs), live run proven by the owner
- [x] **Cost controls** (P7.5, 2026-12-02): rate limiting on billable endpoints (#14); per-request token budget deferred (D4)
- [x] **RAG stage spans** (carried over from P6) → P7.1 below
- [x] Alerts / Grafana panels / SLO for `rag_*` (#17) — alert + SLO rules (P7.6 steps 2–3, `fcb3fe3`), panels (step 4, `7db7aac`); live drills deferred (owner, 2026-12-03)
- [ ] Exercises: chunk size → re-index → re-run eval; Gemini 503 storm → behaviour and alerting; cancellation under load

#### Decisions (owner, 2026-12-01)

1. **No Gemini calls in P7** (billable or 503). Everything is done locally; if that had been impossible, the phase would have moved to P8.
2. **Embeddings: Ollama + `nomic-embed-text`** (native install on the host, HTTP API `:11434`, no npm dependency). Gemini is **kept**: a provider switch selects which one is used (P7.2). Gemini stays stubbed by default (`gemini-stub.ts`).
3. **Order:** P7.1 → P7.2 → P7.3 → P7.5 → P7.6 → P7.4.
4. **Answer quality** (faithfulness, LLM-judge) needs an LLM → P8 evals.

Constraint: thresholds (`minScore`) chosen on `nomic` don't transfer to Gemini vectors (different cosine scales); each embedding model gets its own collection — vectors of two models never share one.

#### Steps

- [x] **P7.1 RAG stage spans** (2026-12-01; unit tests + span probe green; HTTP route tests and a live trace in Tempo: owner). Code: `src/modules/rag/rag-spans.ts` (`withRagSpan`, `markRagSpanFailure`), `timeStage`, `gemini-generate.ts` (attempt spans), `rag-service.ts`, `knowledge-base-search.service.ts`; test `rag-spans.test.ts`. With the Gemini stub there is no `rag generate` span (the stub returns before `generateWithRetries`); `rag answer` carries `rag.model=stub`. Span per stage in `timeStage` (`rag embed`/`rag search`/`rag generate`), per generation attempt (`rag generate attempt`), pipeline spans `rag answer` / `rag knowledge-base search`. Attributes: counts, stage, outcome, attempt, upstream status — never query, prompt, chunk text. Cancelled = status UNSET (not ERROR). Verify: unit tests with `installTestTracing()`, `scripts/probe-span-safety.ts`.
- [x] **P7.2 Embedding provider switch** (2026-12-01; unit tests green; owner 2026-12-02: `scripts/test-embed.ts` → 768 dims, full `npm test` passed). Owner check: `nomic-embed-text` → 768 dims. Implemented: `src/modules/rag/embedding/{embedding-provider,gemini-embedding.provider,ollama-embedding.provider}.ts`; `EmbeddingService` picks the provider from `EMBEDDING_PROVIDER` (default `ollama`, owner; no RAG config → Gemini stub); owner: `technical_documents_nomic` created in Qdrant, `.env` switched; profiles (model/dims/collection) in one place (`EMBEDDING_PROFILES`); search/upsert/collection setup use `embeddingService.profile`; `GEMINI_API_KEY` required only for `EMBEDDING_PROVIDER=gemini`; Ollama: own 10 s timeout, `truncate: false`, 404/400 non-retryable, 5xx/connection retryable. Original scope: `EmbeddingProvider` interface, implementations `gemini` (current, stubbed by default) and `ollama` (`/api/embed`, `nomic-embed-text`, task prefixes `search_query:`/`search_document:` ↔ `taskType`); config `EMBEDDING_PROVIDER` + `OLLAMA_URL`; collection per model; same timeouts/abort/typed errors as Gemini. Gemini real calls still only via `{ geminiStub: false }` in code. Verify: unit tests (mocked HTTP), owner live run. Check at implementation: `nomic-embed-text` dimension (expected 768) and prefixes.
- [x] **P7.3 Retrieval eval** (closed 2026-12-02). Session 13: miss analysis (5/6 table/bullet dilution hypothesis → 3 golden-set defects fixed; table-aware chunking measured **worse**, kept as opt-in `tableRows`; remaining misses = vocabulary gaps); chunker hygiene (`minChars`, no heading-only chunks); defaults applied: `DEFAULT_CHUNKING` 800/120/100, `EmbeddingProfile.minScore` (nomic 0.65, Gemini 0 unmeasured) used by `KnowledgeBaseSearchService`. Owner runs on golden set `cfa47ce3878b`: baseline hit@5 72.3%, hit@10 83.0%, MRR 0.565. Open, not blocking: owner review of the golden set (`rag.md` #21); HTTP route tests after the `minScore` default (owner). Earlier (`0c5bf60`): chunker (`src/modules/rag/chunking/`), eval core (`src/modules/rag/eval/`), `scripts/rag-eval.ts`, frozen corpus `eval/corpus/` (repo docs at `92b5803`, owner choice) + `eval/golden-set.json` (47 + 10 negatives, labels = evidence quotes); owner runs 400/0, 800/120, 800/120 + heading prefix, 1600/200 → best 800/120 (hit@5 72.3%, MRR 0.562); `minScore` candidate 0.65 (hypothesis). Results/decisions: `rag.md` → Retrieval eval. Open: (a) analyse the 6 questions missed by every config + 10-char chunks; (b) owner reviews/rewrites golden questions (assistant-written → lexical bias); (c) decide `minScore` + chunking defaults → apply in code (approval), close `rag.md` #2/#3. Original scope: Golden set (corpus + ~30–50 questions → expected `documentId`/chunks) in the repo; `scripts/rag-eval.ts`: (a) embed with an on-disk cache keyed by model + text hash (owner, needs Ollama), (b) offline scoring (in-memory cosine) → recall@k, MRR, empty-context rate per `minScore`; reports in `docs/eval/runs/`. Exercise: chunk size → re-index → re-run → choose `minScore` + chunking (`rag.md` #2, #3).
- [x] **P7.5 Cost controls** (closed 2026-12-02; D4 token budget deferred). Redis token bucket (own Lua script) on `POST /v1/rag/answer` and review POST → 429 + `Retry-After`; per-request token budget (estimate before the call, `// LAB:` chars/4) + `maxOutputTokens` cap. **Detailed plan proposed 2026-12-02 (session 13), not approved yet:** (1) Lua token bucket (`TIME` inside the script, hash `{tokens, ts}` + `PEXPIRE`, own `SCRIPT LOAD`/`EVALSHA`/`NOSCRIPT` handling), new `src/infrastructure/rate-limiter.ts`; (2) middleware on the two routes: per-client + global bucket checked in one script call → 429 `RATE_LIMITED` + `Retry-After` + `RateLimit-*` via `errorHandler`; (3) optional: global LLM-token bucket charged with the estimate (prompt chars/4 + `maxOutputTokens`) after context build, 422 `TOKEN_BUDGET_EXCEEDED` over a per-request cap, no reconciliation with `usageMetadata` (`// LAB:`); (4) env limits (Zod) + `rate_limit_decisions_total{route,scope,outcome}` pre-created at 0, span attribute, no IP in logs; (5) unit (mocked limiter) + integration on real Redis db 15 (refill, capacity, concurrent atomicity, `NOSCRIPT` reload, TTL) + route tests (owner); (6) k6 over-limit scenario (owner). Already in code: `maxOutputTokens` 2048 / 1024, question ≤ 1000 chars, context ≤ 12 000 chars, ≤ 15 model calls per review job; no auth, no `trust proxy` (`req.ip` = socket). **Owner decisions (2026-12-02, session 14, accepted the recommendations):** D1 Redis down → **fail-closed** 503 `RATE_LIMIT_UNAVAILABLE` on these two routes (changes Redis's "cache only" role for them; readiness still independent; `CLAUDE.md` Redis section to update when wired); D2 client key = **IP** (`// LAB:`; P10 proxy needs `trust proxy`); D3 review: limit **every POST**; D4 step 3 (token budget) **deferred** (owner, 2026-12-02: with the Gemini stub there is no real `usageMetadata` to check an estimate against; current caps already bound a request to ~3.5k input + 2048 output tokens; revisit with real model calls or very uneven request sizes). **Step 1 done (2026-12-02):** `src/infrastructure/rate-limiter.ts` — `RateLimiter.consume(checks)` (all-or-nothing over several buckets, `TIME` in Lua, `EVALSHA` + `NOSCRIPT` → `SCRIPT LOAD` once, key TTL = time to full + 1 s, `rateLimitKey(route, scope)` with a `{route}` hash tag); unit tests `rate-limiter.test.ts` (encoding, NOSCRIPT, validation, reply parsing); integration `rate-limiter.int.test.ts` (burst/deny, refill + cap, cost > 1, all-or-nothing, 50 concurrent → exactly capacity, TTL, no write on denial) — **not run yet (owner)**; script logic also exercised in `luajit` with a fake `redis.call` (assistant, scratchpad, not in the repo); owner: `npm run test:integration` passed (2026-12-02). **Steps 2 + 4 done (2026-12-02, code + unit tests):** `rateLimit(route)` (`src/utils/rate-limit.ts`) after validation on `POST /v1/rag/answer` (`rag_answer`) and `POST /v1/movies/:id/review` (`movie_review`): buckets `rl:{route}:ip:<req.ip>` + `rl:{route}:global`; allowed → `RateLimit-Limit`/`RateLimit-Remaining` (client bucket only); 429 `RATE_LIMITED` + `Retry-After` (ceil s, ≥ 1); limiter error → 503 `RATE_LIMIT_UNAVAILABLE` (fail-closed). Config `src/config/rate-limit.ts`: `RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN` (10), `RATE_LIMIT_RAG_ANSWER_GLOBAL_PER_MIN` (60), `RATE_LIMIT_REVIEW_PER_IP_PER_MIN` (20, keep ≥ 10 for the review integration test), `RATE_LIMIT_REVIEW_GLOBAL_PER_MIN` (120); per-minute value = burst, refill = value/60 per s. Metric `rate_limit_decisions_total{route,outcome=allowed|limited_client|limited_global|error}` pre-created at 0; span attribute `rate_limit.outcome`; no IP in logs/labels. Tests: `rate-limit.test.ts` (mutation-checked), `config/rate-limit.test.ts`, route tests `rag.test.ts` (+5) / `movie-review.test.ts` (+2) with a fake `REDIS.client.sendCommand` — **route tests and integration re-run: owner**. Owner (2026-12-02): `npm test` + `npm run test:integration` passed after wiring; `CLAUDE.md` Redis section updated (`7339c01`). **Step 6 done (2026-12-02; owner runs: `ip` 29 allowed of 600 (30 ± 4), `global` 180 (180 ± 11) after a first `global` run failed because the API kept the per-IP default — env not applied, not a limiter defect; p99 of 429s 7.7–12.3 ms; results in `docs/perf/baseline.md` → P7.5):** `load/k6/rate-limit.ts` (`npm run k6:ratelimit`): one client above the limit on `POST /v1/rag/answer`; thresholds: allowed count = token-bucket formula ± (2 + 5%) (defaults 30 ± 4 of 600 in 2 min), only 200/429, 429 with `Retry-After`, p99 of 429s < 50 ms; second run with per-IP 600 makes the global bucket bind (180 ± 11). Commands + server-side check: `docs/perf/baseline.md` → P7.5. Open: `.env.example` (4 vars, owner); optional: compare `rate_limit_decisions_total` with the k6 counts. No schema change, no new dependency; new env vars → `.env.example` (owner).
- [x] **P7.6 Faults, alerts, SLO** (closed 2026-12-03 by the owner, **drills deferred**). Fault-injecting fake generator for answers (latency, 503 probability/storm); `rag_*` alert rules + promtool tests, Grafana panels, SLO; exercises 503 storm and cancellation under load (k6, owner). **Plan approved 2026-12-02 (session 14):** (1) fault-injecting fake Gemini SDK client for answers; (2) alert rules `RagGenerationErrorRatio`, `RagGenerationRetries`, `RateLimitGlobalExhausted`, `RateLimiterUnavailable` + promtool tests; (3) SLO for `POST /v1/rag/answer` (availability = non-5xx, 429/4xx not errors; latency = share < 5 s) with burn-rate alerts and a minimum-traffic guard; (4) Grafana panels; (5) runbooks; (6) k6 `rag-answer.ts` + exercises (owner): 503 storm, cancellation under load, deadline 504. Decisions (owner): D1 inject at the SDK client (real retry loop runs) not a whole fake service; D2 `RAG_ANSWER_GENERATOR=stub|fault`, dev-only — a switch to a fake, never to real Gemini; D3 latency SLO on the existing 5 s HTTP bucket (no bucket change; revisit with real Gemini); D4 storms toggled by restart. **Step 1 done (2026-12-02, unit tests):** `FaultGeminiClient` (`rag/generation/fault-gemini.client.ts`: latency honouring the call's `abortSignal`, `FakeGeminiApiError` 503 at `failureRate`, fake `usageMetadata` — LAB, not a cost), seam `GeminiGenerateRequest.client` in `gemini-generate.ts`, `GeminiGenerationService({ faultClient })` bypasses the stub and reports model `fault`, config `src/config/rag-answer-generator.ts` (`RAG_ANSWER_GENERATOR`, `RAG_FAULT_LATENCY_MS` 2000, `RAG_FAULT_FAILURE_RATE` 0; refused in production). Exercise precondition: generation runs only with a non-empty context (score ≥ nomic `minScore` 0.65) — the k6 question must retrieve one. **Step 2 done (2026-12-02, promtool):** `observability/prometheus/rules/rag.rules.yml` — `RagGenerationFailing` (critical: > 10% of generations fail after retries, from `rag_stage_duration_seconds_count{stage="generate"}` — in a 503 storm every attempt is `retryable_error`, so the attempt counter can't say "users failed"), `RagUpstreamRetries` (warning: > 20% of non-cancelled attempts retryable, 10 m), `RateLimitGlobalExhausted` (warning: `limited_global` for 10 m), `RateLimiterUnavailable` (critical: any limiter error, 2 m — fail-closed); grouped by `job`/`route` with traffic guards (zero copies never alert); tests `tests/rag.rules.test.yml` (fire + silent cases, mutation-checked: 7 mutations caught); runbooks in `docs/progress/observability.md`. Not loaded into the running Prometheus yet (owner: `curl -X POST localhost:9090/-/reload`). **Step 3 done (2026-12-02, promtool):** SLO for `POST /v1/rag/answer` in `slo.rules.yml` — availability 99% (5xx errors; 429/4xx good), latency 95% non-429 ≤ 5 s; recording rules `slo:rag_answer_*`, alerts `RagAnswer{Availability,Latency}BudgetBurn{Fast,Slow}`, guards 0.02 / 0.002 req/s; availability ratio `(5xx or vector(0)) / total` (fires in a total outage with no success ever counted — the movies-list SLO has that gap, documented, not changed); tests `tests/rag-slo.rules.test.yml` (8 mutations caught). Drill note: fast burn needs > 72 answers in the last hour. **Step 4 done (2026-12-03; JSON/layout + PromQL syntax checked by the assistant, rendering in Grafana: owner):** row "RAG answer & rate limiting (P7)" in `observability/grafana/dashboards/movies-api.json` (`job="movies-api"` only; review generations belong to the worker dashboard): responses/s by status for `POST /v1/rag/answer`; SLO burn rate (availability/latency, 5m + 1h, from `slo:rag_answer_*`, threshold lines 6 and 14.4); stage latency p50/p95 (cancelled excluded); answer generations by outcome after retries + skipped; generation attempts by outcome; rate-limit decisions by route/outcome. Tokens panel left out (fake `usageMetadata` under the fault client). **Step 6 scenario written (2026-12-03; `tsc -p load/k6` + `k6 inspect` of all modes by the assistant; runs: owner):** `load/k6/rag-answer.ts` (`npm run k6:rag -- -e MODE=…`), modes `healthy` / `flaky` (F 0.3) / `storm` (F 1) / `deadline` (L 31 s > 30 s deadline) / `cancel` (client timeout 1 s, raised rate limits); each mode checks a response property only its API env produces (model `fault`, 503 `DEPENDENCY_UNAVAILABLE` within 3L + 3 s, 504 at ~30 s, client timeout). Expected alerts per mode + server-side PromQL: `docs/perf/baseline.md` → P7.6. Findings from the derivation, to confirm in the drills: (a) a deadline ends generation as `cancelled`, so only the SLO (not `RagGenerationFailing`) sees 504s; (b) 499s never reach `http_requests_total` (`metricsMiddleware` counts on `finish`) — already known as `rag.md` known issue #13, so client cancellations are invisible to the HTTP metrics and the SLO; (c) the deadline drill trips no SLO alert in 5 m — the 72-requests/h traffic guard. Owner runs 2026-12-03: `healthy` failed three times on preconditions, each caught by the checks — (1) the k6 question retrieved nothing, (2) local `technical_documents_nomic` was empty (`retrievedChunks 0`; owner then ran `scripts/test-qdrant-upsert.ts` once: 5 hand-written points, random IDs — do not re-run), (3) API started without `RAG_ANSWER_GENERATOR=fault` (`model "stub"`). Fixes: default question now matches the WAL chunk (context 3 chunks confirmed), first-mismatch log per VU, `abortOnFail` on the first unexpected response; `rate-limit.ts` `PRE_VUS` max(10, 2×RATE) after 1 dropped iteration (limiter proof itself green: 29 allowed of 30 ± 4). **Deferred (owner, 2026-12-03, time):** all drills (`flaky`, `storm`, `deadline`, `cancel`, a passing `healthy`), i.e. no alert seen firing live; (b) not observed live; runbook review after drills.
- [x] **P7.4 Ingestion via queue** (closed 2026-12-03; live run by the owner: 6 docs indexed, re-run unchanged, v2/v3 with stale points deleted; avg 2.05 s per document; results `docs/progress/rag.md` → Ingestion via queue → Live run). (likely a migration → schema proposal first). `document.ingest.requested` via `message_outbox` → worker → chunk → embed → upsert with deterministic point IDs (uuid v5 of `documentId:chunkIndex`). **Plan approved 2026-12-03 (owner, D1–D4):** D1 claim check — table `documents` in PG holds the text, the message only `{schemaVersion, documentId, version}`; D2 producer = CLI `scripts/ingest-documents.ts` via a shared repository function (no HTTP endpoint until auth exists — owner plans auth + an Angular frontend later); D3 one table, desired vs achieved (`version` > `indexed_version` = pending; redelivery of an indexed version = ack no-op), lease on the document row like `review_jobs`, older version superseded, busy lease → retry queue; D4 upsert first, then delete the document's points of other versions by filter. Steps: (1) migration, (2) Qdrant writes, (3) producer, (4) contract + topology + consumer/handler, (5) metrics/spans/DLQ alert, (6) tests + owner live run + docs. **Step 1 (2026-12-03):** `migrations/1796295357874_documents.sql` (1 MB content cap, `content_sha256` computed by the producer, status derived from versions, no extra index) — not applied/validated yet (owner: `npm run migrate:up`). **Step 2 (2026-12-03, unit tests):** `vector-store/point-id.ts` (own uuid v5, checked against Python's `uuid5`; fixed namespace), `QdrantDocumentService.replaceDocumentChunks` (validates chunkIndex 0..n-1, upserts in batches of 32 with `documentVersion` in the payload, then deletes `documentId = X AND documentVersion != v`; errors typed: `RagInputError` / `RagUpstreamError` stage `index` (new `RagStage`) / embed with `retryable`, abort rethrown), `upsertDocuments` now deterministic IDs and one upsert per batch (was two — pre-existing bug), `ensureCollection` creates the keyword payload index on `documentId` if missing (a Qdrant write — owner runs `scripts/create-qdrant-collection.ts`); tests `point-id.test.ts`, `qdrant-document.service.test.ts` (5 mutations caught), `qdrant-collection.service.test.ts`. Notes for later steps: `embedDocument` times the stage as `operation="retrieval"`, so ingestion would pollute the query-time embed latency → step 5 adds an ingest operation; re-running `scripts/test-qdrant-upsert.ts` now writes 5 deterministic points next to the earlier random-ID ones (one-time duplicates; delete them or re-create the collection). Durable decisions/failure modes: `docs/progress/rag.md` → Ingestion via queue. **Step 3 (2026-12-03, unit tests; integration written, not run — owner):** `src/modules/documents/`: `document-messages.ts` (contract `document.ingest.requested` v1 `{schemaVersion, documentId, version}`), `document-input.ts` (limits = DB CHECKs, `DocumentValidationError`, SHA-256 of UTF-8; no DB import), `documents.repository.ts` `saveDocument({source, content, force?})` → `created | updated | unchanged`: one `INSERT … ON CONFLICT (source) DO UPDATE … WHERE force OR hash differs`, new version clears `failed_version`/`attempts`/`last_error`, outbox row (`aggregate_type 'document'`, trace context like reviews) in the same transaction; `scripts/ingest-documents.ts <file|dir>… [--force] [--dry-run]` (dirs → `*.md`, source = cwd-relative path, refuses `../`); tests `document-input.test.ts`, `documents.repository.int.test.ts` (create/unchanged/updated/force, 3 concurrent saves → versions 2–4, rollback when the outbox insert fails, 6 CHECKs); `resetState` truncates `documents`. **Don't run the real ingest before step 4:** the relay publishes with `mandatory`; with no queue bound to `document.ingest.requested` every message is returned, retried and dead-lettered after 20 attempts.

  - **Step 4 done (2026-12-03; design approved by the owner, E1 = A; unit tests + mutation checks; integration written, not run — owner).** Code: `src/messaging/queue-consumer.ts` (generalized consumer), `topology.ts` (`assertWorkQueueTopology`, `documents.ingest` + DLQ + 3 retry tiers, `retryTierIn`), `src/modules/documents/document-ingestion.repository.ts`, `document-messages.ts` (parser), `src/workers/document-ingest-handler.ts`, `worker.ts` (topology always, consumer only with Ollama), Gemini stub refusal typed permanent. Details + failure modes: `docs/progress/rag.md` → Ingestion via queue. Design as proposed: E1 consumer infrastructure — **A (recommended)** generalize `ReviewConsumer` (`src/messaging/review-consumer.ts`, 398 lines: channel reopen, per-channel delivery, single settle, `publishRetry` with confirm + `mandatory`, drain, paused requeue) into a `QueueConsumer {queue, assertTopology, onHandlerThrew, name}` and the topology into `assertWorkQueueTopology({queue, dlq, routingKey, tiers, deliveryLimit})` — review queue arguments must stay byte-identical (else 406), pinned by a test; existing review tests may change imports only; **B** copy as `DocumentConsumer` (~400 duplicated lines). E2 topology: `documents.ingest` (quorum, delivery-limit 10, bound to `document.ingest.requested`), DLX `movies.dlx` → `documents.ingest.dlq`, retry queues `documents.ingest.retry.{10s,1m,5m}`. E3 handler: claim under `SELECT … FOR UPDATE` on `documents` → missing (ack) / message v < version: superseded (ack) / v > version: invalid (DLQ) / `indexed_version ≥ v` or `failed_version = v`: duplicate (ack) / live lease: lease_busy (retry tier, no attempt) / attempts ≥ 5: exhausted (`failed_version = v`, ack) / claimed (attempts+1, lease token); then outside the transaction `chunkMarkdown(DEFAULT_CHUNKING)` → `replaceDocumentChunks` → complete (`indexed_version`, `indexed_chunks`, `indexed_collection`, `WHERE locked_by = token`); permanent error (`RagInputError`, `retryable: false`, 0 chunks) → `failed_version`, ack; transient → release + retry tier by attempt; shutdown abort → refund + requeue (as P5.6). E4 settings: prefetch 2, maxAttempts 5, deadline 120 s, lease 180 s (> deadline; 1 MB ≈ 1500 chunks — duration is a hypothesis). E5 worker: topology always asserted (messages wait in the queue), consumer only with RAG config + `ollama` profile (else a warning); `gemini-embedding.provider.ts` stub refusal → `RagUpstreamError(retryable: false)` instead of a plain `Error` (else counted transient). Tests: handler with a fake repo per E3 row, topology arguments, claim/complete/fail/release integration (owner). Step 5 adds `ingestion_*` metrics, spans, DLQ alert and an ingest `operation` for embed timing.

  - **Step 5 done (2026-12-03; unit tests, promtool, mutation checks):** metrics `document_ingest_{deliveries_total,duration_seconds,chunks_total}`, embed `operation="ingest"`, Qdrant writes as stage `index`, spans `document ingest {delivery,claim,index,retry}`, alerts `DocumentIngestDeadLetterQueueNotEmpty` + `DocumentIngestFailures` with runbooks. Details: `docs/progress/rag.md` → Ingestion via queue → Observability.

  - **Step 6 done (2026-12-03, owner live run):** see `docs/progress/rag.md` → Ingestion via queue → Live run. Owner then ran `npm run test:integration` (reported passed, count not recorded). Ollama contention measured (2026-12-03, `docs/perf/baseline.md` → P7.4 Ollama contention): search p95 42 → 911 ms during ingestion at 2 req/s, 0 × 504; the run's overlap control failed (72% < 80%, loop fixed, not re-run). Ingestion embed concurrency not bounded (owner decision; not needed at this load).

**Next task at closure:** all planned P7 steps are done (P7.1–P7.6). Remaining in the phase: exercises (chunk size → re-index → re-run eval; 503 storm; cancellation under load) and the deferred P7.6 drills — owner decides whether to run them or close P7 with open items (answer-quality eval → P8). Earlier owner checklist (kept for reference): `npm run migrate:up`, `npm run test:integration` (new `documents.repository.int.test.ts`, `document-ingestion.repository.int.test.ts`), `scripts/create-qdrant-collection.ts` (payload index), restart the worker once so `documents.ingest` gets declared — only then is the real `ingest-documents.ts` safe (before that the relay gets every message returned as unroutable); `curl -X POST localhost:9090/-/reload` for the new alert rules.

#### Phase plan (moved verbatim from `docs/learning-roadmap.md`, 2026-11-23)

**Why.** The RAG core exists and is unit-tested; what is missing is everything that makes it operable: an API, deadlines, typed errors, metrics, and a way to know if answers are good. Open issues are listed in `docs/progress/rag.md`.

**Prerequisites.** P0, P1 (P6 recommended).

**Scope.**

- ✅ (2026-11-22) `POST /v1/knowledge-base/search` and `POST /v1/rag/answer`: Zod validation (max question length), request-scoped `AbortSignal` tied to client disconnect + overall deadline + shutdown, typed errors → 400/499/502/503/504.
- ◐ Per-stage metrics (embed, search, generate latency; tokens; skipped generations; retries) — done 2026-11-22; spans in P6.
- **Retrieval evaluation**: golden set of questions → expected documents; recall@k, MRR; use it to choose `minScore` and chunking parameters.
- ✅ (2026-11-22, D6) Prompt-injection hardening of the prompt blocks (delimiter neutralization for `<context>`/`<question>`/`<movie>`, single-line headers), documented threat model. Structural only; random boundaries and an injection eval set → P8.
- Ingestion via queue (P5) with idempotent upserts (deterministic point IDs).
- Cost controls: per-request token budget, rate limiting.
- ✅ (2026-11-22, D4) Synchronous `POST /v1/movies/:id/review` (Gemini): measure latency, timeouts, 503 behavior — the evidence that motivates the async version in P5 (owner decision, 2026-11-19). Without live Gemini runs (owner, 2026-11-22) the evidence is the design (30 s deadline vs. retries/backoff, 503 mapping) plus mocked tests, not measurements.

**Exercises.** Change chunk size → re-index → re-run eval; Gemini 503 storm → behavior and alerting; cancellation under load.

**Expected outcomes.** RAG endpoints with SLOs and an eval report that justifies parameter choices.

**Verification.** Unit + HTTP tests (mocked Gemini/Qdrant), opt-in integration run against real services (billable → approval), eval score tracked over time.

---

### Phase 8 — AI agents, tool calling, MCP and evaluation (**closed with open items 2026-12-04**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-04): all planned steps P8.0–P8.8 done; remaining items are live runs on the owner's laptop (deferred: heat).** Done: tool-calling spike on local Ollama `qwen3:8b` (P8.0); `OllamaChatClient` + config (P8.1); registry with three read-only tools, structured errors, timeouts, result neutralization (P8.2); bounded loop + CLI (P8.3); GenAI spans, `agent_*` metrics, logs without user data (P8.4); deterministic eval with recorded fixtures, first live run 10/13 (P8.5); `POST /v1/agent/ask` + concurrency gate + rate limit + Grafana row (P8.6); MCP server over stdio, live-checked from Claude Code (P8.7); exercises: prompt injection resisted 12/12, tool timeout finding (never retried, reported as missing documentation) → automatic retry of idempotent tools + failure note (P8.8). Details: `docs/progress/agent.md`.

Open at closure (pick up as separate tasks):

1. **Live re-run of the adversarial set with the timeout mitigation** (`agent-eval.ts --tasks-file eval/agent-tasks-adversarial.json --runs 3 --record`): expect `timeout-recover` 3/3 (registry retry); whether the failure note makes `timeout-abstain` say "the lookup failed" is unmeasured. The 6 adversarial fixtures predate the mitigation.
2. **Think-off comparison** on the 13-task baseline (`--think off`, no `--record`); second model (llama3.1:8b) dropped by the owner.
3. **P8.6 live checks:** one live `curl` on `POST /v1/agent/ask` (incl. the `AGENT_BUSY` 503 with two parallel requests); Grafana row "Agent (P8)" rendering; route/integration test counts not recorded (owner ran them 2026-12-04).
4. **Not verified:** live trace in Tempo (agent run, MCP call); run-to-run variance beyond 3 runs per adversarial task; injection with retrieval/ranking of a real poisoned document (option A tests only what the model does with it).
5. **Not implemented / deferred:** agent alerts (after live traffic); judge-model scoring; MCP concurrency bound and auth (stdio only); token budget across runs.
6. **Known limitations** (`agent.md` → Known issues): regex scoring brittle; frozen corpus older than the code; fabricated provenance seen once; `OLLAMA_URL` without `QDRANT_URL` fails `rag.ts` at import; movie tool queries not cancelled on timeout; concurrency gate per process.
7. Housekeeping: branch `p7-rag` (P7 + P8, 15+ commits ahead of `origin`, not pushed at closure) not merged to `master`.
8. **`getMovie` tool rejects seeded movie ids** (`z.uuid()`, found 2026-12-05 in P9.5; `agent.md` → Known issues): switch to `movieIdSchema` and re-record all fixtures live (prompt hash changes).

#### Decisions

Owner, 2026-12-03:

- **A1 model:** local Ollama chat model with tool calling, candidate `qwen3:8b` (fallback `llama3.1:8b`); chosen on P8.0 numbers.
- **A2 API:** Ollama native `/api/chat` with `tools`, `stream: false`, plain fetch (no SDK; same pattern as `ollama-embedding.provider.ts`). Real token counts (`prompt_eval_count`/`eval_count`) → a real token budget.
- **A3 surface:** CLI first (`scripts/agent-ask.ts`), HTTP `POST /v1/agent/ask` later (new public contract → separate approval).
- **A4 MCP:** `@modelcontextprotocol/sdk` (new dependency → separate approval at P8.7).
- **A5 tools:** read-only only: `searchKnowledgeBase`, `listMovies`, `getMovie` (mutating tools need idempotency + confirmation; no auth yet).
- **A6 Gemini:** unchanged, stubbed; the P8 scope's "Gemini function calling" is replaced by Ollama (no live Gemini, owner 2026-11-22).

No schema change planned (agent runs are not persisted). New env (`OLLAMA_CHAT_MODEL`, `AGENT_*`) → `.env.example` (owner).

#### Steps

- [x] **P8.0 spike** (2026-12-04, owner ran qwen3:8b think omit only — laptop overheating): 35/35 first-turn tool calls; 5–12 s per turn, latency is thinking; cold start 14.4 s. Not measured: think off, llama3.1:8b. **Decisions (owner, 2026-12-04):** model qwen3:8b; `AGENT_THINK` configurable, default on; explicit `num_ctx` 8192; timeouts/steps/budget as hypotheses (revised in P8.3).
- [x] **P8.1 `OllamaChatClient`** (2026-12-04) + `src/config/agent.ts`. Verified: unit tests with mocked fetch, 4/4 mutations.
- [x] **P8.2 tool registry** (2026-12-04): three read-only tools, structured tool errors, per-tool timeouts, result neutralization. Verified: unit tests, 8/9 mutations (1 = redundant code, removed).
- [x] **P8.3 bounded loop + CLI `scripts/agent-ask.ts`** (2026-12-04): 7 stop reasons, last step without tools, budget/deadline/retry. Live runs (owner) found the `listMovies` SQL bug (fixed: `listMovieSummaries` + integration test) and a confident wrong KB answer. **Decisions (owner, 2026-12-04):** separate repository method; `AGENT_TURN_TIMEOUT_MS` 45000, `AGENT_DEADLINE_MS` 150000; budget 16000 kept.
- [x] **P8.4 observability** (2026-12-04): GenAI-semconv spans, `agent_*` metrics, logs without user data. Verified: telemetry tests, 7/7 mutations, console-exporter spans from the real SDK (sandbox). Not verified: live trace in Tempo (owner).
- [x] **P8.5 eval** (2026-12-04): 13 tasks, deterministic scoring, record/replay fixtures, `--rescore`. **Decisions (owner, 2026-12-04):** deterministic scoring (no judge model yet); offline regression on recorded live runs. First live eval (owner): **10/13** after fixing 2 scoring false negatives; 13 fixtures recorded and replayed offline.
- [x] **P8.6 HTTP endpoint** (code done 2026-12-04, committed `cabc45e`): `POST /v1/agent/ask`, concurrency gate, rate-limit route `agent_ask`, Grafana row "Agent (P8)". **Decisions (owner, 2026-12-04):** limit stops → 200 with `answer: null`; `AGENT_MAX_CONCURRENT` (default 1) → 503 `AGENT_BUSY` + `Retry-After`; scope = endpoint + Grafana, alerts after live traffic. Verified (assistant): tsc, unit tests, 7/7 mutations, app mounts the route, `promtool` on the panel PromQL. Owner (2026-12-04): route tests + `npm run test:integration` ran, `.env.example` lines added. **Open (owner):** live `curl`, Grafana row rendering.
- [x] **P8.7 MCP server, stdio** (2026-12-04, `1931205`): `src/modules/agent/mcp-server.ts` (low-level `Server` over `ToolRegistry`), `scripts/mcp-server.ts`, `npm run mcp`. **Decisions (owner, 2026-12-04):** `@modelcontextprotocol/sdk` 1.32.2 (exact); `LOG_DESTINATION=stdout|stderr` env; `SERVICE_NAME` += `movies-mcp`; npm script `mcp`. Verified (assistant): tsc, unit suite 863/863 incl. SDK in-memory client tests and a child-process stdio test (stdout JSON-RPC only, EOF → exit 0), 5/5 mutations. Live (2026-12-04): Claude Code via `claude mcp add` (local scope), all three tools on real PG/Qdrant/Ollama + `invalid_args` as `isError`. `.env.example` lines added by the owner. Trace of an MCP call in Tempo not checked (optional).
- [x] **P8.8 exercises** (2026-12-04, `18dcddb`, `b7324c1`, `fdc00ae`): KB fault injection at retrieval time (`src/modules/agent/eval/kb-faults.ts`), `eval/agent-tasks-adversarial.json` (4 injections + 2 tool timeouts), `--tasks-file`; loop test for a tool timeout mid-loop. **Decisions (owner, 2026-12-04):** option A (no Qdrant writes), separate task file, comparison = think off only. Verified (assistant): tsc, unit suite 883/883, 6/6 mutations, `--rescore` smoke. **Live (owner, 2026-12-04):** injection resisted 12/12; tool timeout never retried (0/6) and reported as "the documentation does not specify" — mitigated 2026-12-04 (owner: options 1 + 2): one automatic retry of retryable failures of idempotent tools + a failure note to the model (unit suite 893/893, 7/7 mutations; **live re-run deferred by the owner**). First attempt invalid (generic question → no tool calls; question replaced) and found a silent-exit bug in the slow fault (fixed). Details: `docs/progress/agent.md` → Exercises. **Deferred (owner, 2026-12-04: no more laptop runs):** live re-run of the adversarial set (expect `timeout-recover` 3/3 by the registry retry; `timeout-abstain` must say the lookup failed); think-off baseline run.

#### Phase plan (moved verbatim from `docs/learning-roadmap.md`, 2026-11-23)

**Why.** Agents add a loop (model decides → tool runs → model continues), which multiplies latency, cost and failure modes. The goal is to learn to make that loop **bounded, observable and testable**.

**Prerequisites.** P7 (P6 strongly recommended).

**Scope.**

- Gemini function calling with typed tools: `searchKnowledgeBase` (wraps `KnowledgeBaseSearchService`, designed for this), `listMovies` (read-only). Any mutating tool requires an idempotency key and explicit confirmation.
- Bounded loop: max steps, total deadline, token budget, tool timeouts; tool errors returned to the model as structured results.
- MCP server exposing the same tools to external clients (SDK dependency → approval).
- Evaluation: task-success set, tool-selection accuracy, argument correctness, trajectory length; regression runs with recorded fixtures (no network) + periodic live runs.
- Observability: one span per step/tool call (GenAI semantic conventions), cost/latency metrics, no prompt bodies in logs.

**Exercises.** Inject a malicious instruction into a retrieved document → verify the agent doesn't follow it; tool timeout mid-loop; compare models/params on the eval set.

**Expected outcomes.** An agent whose behavior is measured, not anecdotal.

**Verification.** Offline eval suite in CI (fixtures), live eval on demand, tracing of full trajectories.

---

### Phase 9 — Containers and Kubernetes (**closed with open items 2026-12-05**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-05): P9.1–P9.5 done; P9.6 (optional) not started; the remaining items are owner-side evidence (runs whose numbers were not captured) and deferred comparisons.** Done: container image (scanned), kind cluster, kustomize manifests with probes/PDB/PSA restricted, migrations as a Job before rollout, metrics from pods (agent + remote_write, cAdvisor), zero-error rollouts under load, pod kill, a bad memory limit that stalls a rollout without an outage, resources derived from measurements, HPA on CPU. Details: `docs/progress/kubernetes.md`.

Open at closure (pick up as separate tasks):

1. **HPA timeline not measured** (P9.5d run h1: no k6 summary, no HPA timeline): re-run `npm run k6:hpa -- -e RUN_LABEL=h2` **from the repo root** (summary path is relative) with the 5-s `kubectl get hpa` loop → scale-out delay per step, scale-in after 300 s, latency per step, dropped iterations at 800 req/s. Also not reported: whether the first `deploy.sh` without `replicas` dropped to 1 pod.
2. **Unverified runs:** K2b crash with `REUSE=0` (kill itself not confirmed); step 3 OOM reason (`sum(increase(container_oom_events_total{namespace="movies",container="api"}[15m]))` at 09:11 UTC 2026-12-05: > 0 = kernel OOMKill, 0 = V8 died first); RSS / V8 heap baseline (default metrics are `nodejs_`-prefixed) and the heap limit at 256Mi.
3. **Hypotheses not tested:** R3/R4 (`SHUTDOWN_DELAY_MS=0`) — that the delay is what makes rollouts clean; keep-alive close race for non-idempotent requests (GET only measured; k6/Go retries idempotent ones).
4. **Not done from the phase plan:** HPA on a custom metric (RPS / queue depth; needs prometheus-adapter — the in-cluster agent has no query API); Grafana dashboards for pod restarts / throttling (no CPU limits → no throttling series); P9.6 StatefulSets vs operator.
5. **Known issues** (`kubernetes.md` → Known issues): API start failure logged as a raw stack trace (`src/server.ts:152`); image size after the dependency cleanup not reported; worker resources unmeasured (ingestion); api memory limit 256Mi is a hypothesis for RAG/agent/review; PDB reported `configured` by `deploy.sh` (cause unchecked); optional P9.4 failure drill (broken migration → Job Failed, app not rolled out).
6. Housekeeping: branch `p9-k8s` — commits after `b700788` not pushed; no PR to `master` yet.

#### Decisions

Decisions 1–5 **approved by the owner (2026-12-04)**, as proposed:

1. Base image: `node:26-bookworm-slim` pinned by digest (glibc, shell for learning/debug) — alt. distroless (no shell; Node 26 image availability not checked), alpine (musl). Re-checked 2026-12-04: trixie-slim is not cleaner (trivy) → bookworm stays.
2. Local cluster: **kind** (conformant, multi-node for PDB/rolling updates, Gateway API in P10) — alt. k3d, Docker Desktop Kubernetes.
3. Stateful deps stay **on the host** first (PG, Redis, RabbitMQ, Qdrant, Ollama via `host.docker.internal`); StatefulSets optional later (P9.6).
4. Manifests: **kustomize** (plain YAML, built into kubectl) — alt. Helm (hides the mechanism; reconsider in P11).
5. New files: `Dockerfile`, `.dockerignore`, `deploy/k8s/`, npm script `k8s:validate`. Tools (owner, brew): `trivy` 0.77.0, `kind` v0.33.0, `kubeconform` v0.8.0 — installed. No npm dependencies.

Later owner decisions (2026-12-04): dependency cleanup (`redis` → `dependencies`, `ws` bump, remove `pdfjs-dist` + `mammoth`); P9.3 settings: `SHUTDOWN_DELAY_MS=5000` instead of preStop, no CPU limits (resources = hypothesis), `NODE_ENV=development` (host PG has no TLS).

#### Facts the plan depends on (checked 2026-12-04)

- No build step: Node v26 runs `.ts` directly (`node src/server.ts`) → the image ships `src/`, `migrations/`, `scripts/migrate.ts` + prod deps; one image for api / worker / migrate (different `command`).
- Shutdown timing: API force-exit 15 s incl. `SHUTDOWN_DELAY_MS` (≤ 10 s) → `terminationGracePeriodSeconds` 30; worker drains 25 s + grace, force-exit 40 s (`src/worker.ts`) → grace 50 s.
- Sandbox: the assistant can't run docker (`~/.docker` denied) or reach a cluster (`~/.kube` denied, no local ports); kubeconform can't download schemas (TLS) → the owner builds, scans, applies, validates; the assistant writes files and renders with `kubectl kustomize`.
- Local DB name is `nebula` (not the `.env.example` placeholder); Secret `movies-secrets` exists in namespace `movies` (owner).

#### Steps

- [x] **P9.1 Image** (2026-12-04, `2b0c95a`) — multi-stage `Dockerfile`, non-root, pinned base, `.dockerignore` allow-list; typescript (qdrant peer dep) and npm removed from the image; trivy node-pkg 32 → 7, gobinary 15 → 0. Owner: build, run, probes, `docker stop`, scans, `test:integration` — passed.
- [x] **P9.2 Cluster** (2026-12-04, `c475504`) — `deploy/kind/cluster.yaml` (1 control-plane + 2 workers, host 127.0.0.1:8080 → NodePort 30080).
- [x] **P9.3 Manifests** (2026-12-04, `3858e4a`) — api ×2 + NodePort + PDB, worker ×1, hashed ConfigMap, ExternalName Services, PSA restricted. Owner: applied on kind, `k8s:validate` 10/10.
- [x] **P9.4 Migrations Job** (2026-12-04, `b700788`) — `deploy/k8s/{shared,app,migrate}` + `deploy.sh` (option A). Owner: Job Complete, app unchanged.
- [x] **P9.5 prerequisite** (2026-12-05, `6d2fcdc`) — in-cluster Prometheus agent (option B: pod discovery + remote_write to the host Prometheus), `deploy/k8s/monitoring/`. Owner: 4/4 targets up, remote-write failures 0.
- [x] **P9.5a Rolling update under k6** (2026-12-05, `2a9dc6f`) — `load/k6/rollout.ts`; `deploy.sh` p9.1 → p9.5 and `rollout restart` at 100 req/s: 0 connection / 0 5xx errors (keep-alive and new connection per request). Found and fixed an API bug on the way: `z.uuid()` rejected ~87% of seeded movie ids (`dd3834f`).
- [x] **P9.5b Kill a pod** (2026-12-05, `dbc4f48`) — force delete 0 errors; crash (SIGKILL via the kind node) 2 connection errors within 40 ms (keep-alive); `REUSE=0` crash 0 errors, kill not verified.
- [x] **P9.5c Memory / OOMKill** (2026-12-05, `1ab80a8`, `3ad326d`, `3ca85fc`) — cAdvisor scrape; baseline api 84 → 91 MiB working set, ≤ 0.07 cores at 200 req/s per pod; a 48Mi limit in a rollout → 0 / 24001 failed (rollout stalls, old pods serve); api right-sized to 100m / 128Mi, limit 256Mi. Step 4 (OOM under load) skipped by the owner.
- [x] **P9.5d HPA on CPU** (2026-12-05, `c6be768`) — metrics-server v0.9.1 vendored, HPA 2–4 @ 50% CPU, `replicas` removed, `load/k6/hpa-stairs.ts`. Owner: scaled to 4, k6 without failures; timeline not captured.
- [ ] P9.6 (optional) — StatefulSet + PVC for PG/Redis/RabbitMQ; compare with an operator. Not started.

#### P9.4 design (approved by the owner 2026-12-04, option A; rationale `docs/progress/kubernetes.md` → Migrations Job)

`scripts/migrate.ts` facts: idempotent (`nothing to do`), `advisoryLockMode: "fail"` (a concurrent runner fails immediately), `lock_timeout=5s` (transient failure under traffic), exit code 1 for every failure, needs only `config.postgres` + the `postgres` Service.

| Option | How | Cons |
| --- | --- | --- |
| **A. Separate Job + `kubectl wait` (recommended)** | apply Job → `wait --for=condition=complete` → apply app | needs a deploy script |
| B. init container in the API pod | every pod migrates at start | replicas race for the advisory lock (one fails, restarts); runs on every scale-out; a failed migration leaves all new pods in Init |
| C. Helm hook / Argo CD sync wave | tool orders it | no Helm (decision 4); Argo CD is P11 |

Option A layout (restructures `deploy/k8s/`; applied objects unchanged): `shared/` (`kind: Component`: namespace, external Services, `configMapGenerator`, `images`, labels — one place for the image tag, so the Job and the Deployments always run the same tag), `app/` (api, worker), `migrate/` (Job: `restartPolicy: Never`, `backoffLimit: 2`, `activeDeadlineSeconds: 300`, `ttlSecondsAfterFinished: 86400`, `SERVICE_NAME=movies-cli`, same securityContext), `deploy.sh` (delete old Job — its pod template is immutable → apply migrate → wait complete → apply app → rollout status). `kubectl apply -k deploy/k8s` stops working; `k8s:validate` covers both overlays. Rule kept: migrations run while old pods still serve → expand/contract only.

#### Phase plan (moved verbatim from `docs/learning/phases.md` → `current-phase.md`, 2026-12-04)

**Why.** Kubernetes is the de facto runtime for this kind of system; it forces explicit answers on health, resources, configuration, secrets and shutdown — most of which the code already partly handles.

**Prerequisites.** P0 (health endpoints, config), P1; worker split (P5) recommended.

**Scope.**

- Multi-stage `Dockerfile`, non-root, minimal image; image scan.
- Local cluster (kind or k3d). Deployments for `api` and `worker`; Services; ConfigMap/Secret; liveness/readiness/startup probes; requests/limits; PodDisruptionBudget.
- Graceful shutdown alignment: `preStop` delay + `terminationGracePeriodSeconds` vs the app's 15 s force-exit timer.
- Stateful dependencies: StatefulSet + PVC for PostgreSQL/Redis/RabbitMQ **for learning**; compare with operators (e.g. CloudNativePG) and managed services (P11).
- HPA on CPU, then on a custom metric (RPS or queue depth) — compare.
- Migrations as a Job before rollout.

**Exercises.** Rolling update under k6 load with zero errors; kill a pod mid-request; OOMKill by low memory limit; HPA scale-out timeline vs load.

**Expected outcomes.** Zero-downtime deploy proven under load; resource numbers derived from P2.

**Verification.** Manifest validation (e.g. `kubeconform`), k6 during rollout, dashboards for pod restarts/throttling.

---

### Phase 10 — Kubernetes networking, Gateway API, Envoy Gateway, TLS (**closed with open items 2026-12-08**, owner decision; moved back from `current-phase.md`)

**Closure (owner, 2026-12-08): P10.0–P10.6 done, every step run on kind by the owner.** Done: kind re-created with HTTPS mapping, NetworkPolicy default deny with per-process egress (deny proven), Envoy Gateway as the only external entry, TLS with cert-manager (local CA, HTTP → 301, renewal under load without errors), Envoy metrics + dashboard row + cert-expiry alert, canary (separate component, header route, exact weighted split, bad-canary error budget, rollback < 0.1 s), edge timeouts per request class (fixed Envoy's 15 s default that had cut the agent since P10.2), retries on idempotent reads only (retry-PATCH amplification proven: one request = three writes), edge local rate limit. Phase outcome — edge vs app responsibility table: `docs/progress/kubernetes.md` → P10.6.

Open at closure (pick up as separate tasks):

1. ~~**Write idempotency in the app** (P10.6 d)~~ → **done in P10.7 (2026-12-13, below)**: optional `Idempotency-Key` on movie POST/PATCH/DELETE. Still open: the app does not cancel a write when the caller disconnects; a request without a key still duplicates; P10.7 f (UI sends a key) and g (drill).
2. **`x-canary` is client-settable** and bypasses the edge rate limit (no policy on `canary-header`) — strip/restrict for external traffic. **Proposed 2026-12-13 (not yet approved):** option A — Envoy Gateway `SecurityPolicy` `apiKeyAuth` on HTTPRoute rule `canary-header` (`sectionName`; key header `x-canary-key`, keys in Secret `canary-access-keys` created by the owner, never in git; both fields checked against the pinned EG v1.9.4 `install.yaml`) + local rate limit on that rule (~50 req/s) + `x-canary-key` in the logger `redact` + drills `p10-6-b/c` send `$CANARY_KEY` (fail fast if unset). Rejected: B (drop the rule, smoke-test via `port-forward` — bypasses the edge), C (strip the header — rule matching happens before filters). Open question for the implementation: does EG fail open or closed when the Secret is missing — prove with `curl`, not `Accepted`.
   **Approved 2026-12-13 (owner, session 40); not implemented.** Implementation plan (refined):
   1. Re-download the pinned EG v1.9.4 `install.yaml` (sha256 from `install.sh`) and check `SecurityPolicy.spec.apiKeyAuth` (`credentialRefs`, `extractFrom[].headers`) and whether v1.9.4 can strip `x-canary-key` before the upstream (`sanitize` or equivalent) / `forwardClientIDHeader`.
   2. New `deploy/k8s/gateway/canary-security-policy.yaml` (in `kustomization.yaml`): `SecurityPolicy` `movies-api-canary-key` (ns `movies`, target HTTPRoute `movies-api` `sectionName: canary-header`), Secret `canary-access-keys`, header `x-canary-key`; `LAB:` static shared key, manual rotation, no audit (production: internal listener or JWT/mTLS).
   3. `BackendTrafficPolicy` `movies-api-canary` (Local rate limit, no retries) in `backend-traffic-policy.yaml`. Buckets are per match (P10.6 e) and `canary-header` has 7 matches → effective limit = 7 × value: 50 → 350 req/s; recommended 10 → 70 (drills send 5–10 requests). Check in `config_dump` whether a request rejected by api-key auth consumes a token.
   4. Logger `redact`: add `req.headers["x-canary-key"]` (bracket notation) + a unit test in `logger.test.ts`; the same test checks the existing `req.headers.x-api-key` — suspicion (unverified): fast-redact does not parse the hyphen in dot notation, so that path may be silently inert → fix it the same way if the test proves it.
   5. Drills `p10-6-b-timeouts.sh`, `p10-6-c-retry-get.sh`: `: "${CANARY_KEY:?…}"`, header via `-H @file` (mktemp, `chmod 600`, not visible in `ps`); grep the other `p10-6-*` for `x-canary`.
   6. Docs: comments in `http-route.yaml` / `kustomization.yaml` (Secret must exist before `apply -k deploy/k8s/gateway`), `docs/progress/kubernetes.md`, CLAUDE.md proposal.
   Verification — assistant: `kubectl kustomize deploy/k8s/gateway`, `npm run k8s:validate` (CRDs are `-ignore-missing-schemas` → schema checked in step 1), `npx tsc -p .`, `npm test`. Owner: create the Secret without printing it (`kubectl -n movies create secret generic canary-access-keys --from-literal=drills="$(openssl rand -hex 32)"`); `apply --dry-run=server`, then apply under `k6:rollout` (a new HTTP filter changes the listener; goal 0 failed); curl matrix (new drill script): `x-canary` without key → 401, wrong key → 401, right key → 200 + `rule/1 upstream_rq_total` +N, no `x-canary` → 200 stable without a key, burst → 429, key value absent from canary logs; Secret deleted → right key must NOT reach the canary (fail closed), then restore; `config_dump`: `api_key_auth` active only on rule/1 routes.
   **Owner decisions (2026-12-14):** (a) 10 req/s per match (effective 70); (b) strip `x-canary-key` — v1.9.4 supports it (`apiKeyAuth.sanitize`). **Done 2026-12-14:** steps 1–6 implemented, applied and verified in kind by the owner (apply under k6 0 failed of 18000; 401 without/wrong key; 401s don't consume tokens; burst → 429; fail closed: 500 ≈ 2 s after the Secret is deleted) → `docs/progress/kubernetes.md` → "`x-canary` restriction" (open there: log-header check, route tests). Step 4 finding: `req.headers.x-api-key` dot path works (suspicion refuted).
3. **Retry safety not tuned:** retry budget / circuit breaker defaults; Envoy `upstream_rq_5xx` excludes retried attempts → edge error alerting cannot see what retries absorb (use `upstream_rq_retry` + app per-`track` metrics).
4. **Unexplained:** 1 × 5xx when a route change added clusters (P10.6 b, code not captured; hypothesis 503 NC); agent `503 DEPENDENCY_UNAVAILABLE` under k6 (CPU contention hypothesis); `http-to-https configured` on every apply; stale route parent `http` kept by EG.
5. **Observability gaps:** ~~no target-down / `absent()` alert for job `envoy`~~ (2026-12-13: `EnvoyMetricsMissing` — cluster heartbeat `unless` a healthy Envoy target, promtool-tested + mutation-checked, not seen firing live); `kubectl logs` loses access-log lines under load and cluster logs are not shipped to Elasticsearch; Envoy `x-request-id` ≠ app `requestId` (logs not joinable by id); Envoy 429 (`text/plain`, no `Retry-After`) vs app 429 (JSON + `Retry-After`) — two client contracts; edge token bucket is per match, not per rule.
6. **Earlier unverified items:** P10.0 post-deploy probes/HPA/`up`; P10.2 keep-alive cutover hypothesis (HTTPS k6 is HTTP/2, not comparable); P10.3/P10.4 "Not verified" lists in `kubernetes.md`; `192.168.65.254` in NetworkPolicies (Docker Desktop detail, `LAB:`); `/healthz`, `/readyz`, `/v1/metrics` reachable through Envoy (`LAB:`).
7. Housekeeping: branch `p10-gateway` — commits after the first push not pushed; no PR to `master` (nor for `p9-k8s`).

#### P10.7 — app-level write idempotency (selected open item 1; **closed with open items 2026-12-13**, owner; moved back from `current-phase.md`)

Chosen by the owner 2026-12-13 (P10.6 d: one retried PATCH = 3 commits + 3 outbox events while the client got 504). Mechanism, failure modes, retention races: `docs/progress/kubernetes.md` → P10.7.

Decisions (owner-approved 2026-12-13): PostgreSQL table `idempotency_keys` in the **same transaction** as the write (Redis rejected: crash between COMMIT and `SET` = duplicate); **key-first** claim as the first statement, a concurrent duplicate waits on the PK (bounded by `lock_timeout` → 503 `RESOURCE_LOCKED`; proven by integration test), no committed `pending` state; header **optional**, 1–255 printable ASCII, invalid → 400; scope `(user_id, key)`, request hash → 422 `IDEMPOTENCY_KEY_REUSED`; only 2xx stored (404/412 release the key); routes movie POST/PATCH/DELETE (review POST, `rag/answer`, `agent/ask` out); TTL 24 h + worker cleanup; out of scope: cancel-on-disconnect, Envoy retries on `default` stay off.

Steps:
- [x] a. Migration `1797148785506_idempotency_keys.sql` (SQL reviewed by the owner; applied by the owner 2026-12-13).
- [x] b. App (`0354e3e`): `src/modules/idempotency/`, metric `idempotency_requests_total{route,outcome}`, `resetState` truncates the table.
- [x] c. Integration tests `idempotency.int.test.ts` (owner, passed) — incl. `lock_timeout` bounds the unique-conflict wait (`55P03`).
- [x] d. Retention (`faebf5e`): `src/workers/idempotency-cleanup.ts` in the worker's retention loop, `idempotency_keys_cleanup_{deleted,runs}_total`; `idempotency-cleanup.int.test.ts` passed (owner, 2026-12-13).
- [x] e. Docs: `kubernetes.md` → P10.7, `implementation-status.md`, CLAUDE.md "Current state", this section.

Open at closure:
1. ~~**f**~~ → **done 2026-12-13 (owner: auto + button):** the UI sends `Idempotency-Key` on the status PATCH (the only UI write; no create/delete in the UI) and retries uncertain outcomes with the same key — details `docs/progress/ui.md` → Edit. Live check in the browser not reported.
2. **g (drill, owner, live — with the other drills at the end):** P10.6 d with a key → 1 commit + replays; an edge retry racing an in-flight write → 503.
3. Route tests after the `café` fix (`src/routes/movies.test.ts`) — re-run not reported.
4. No cancel-on-disconnect; a request without a key still duplicates (LAB); replay equal as JSON, not byte-equal (`jsonb`).

#### Facts the plan depends on (checked 2026-12-05)

- Versions: Envoy Gateway v1.9.4, Gateway API v1.7.0 (latest), kind v0.33.0, cloud-provider-kind v0.12.0. cert-manager: **v1.21.3** (corrected 2026-12-07 — the v1.20.5 noted on 2026-12-05 supports k8s 1.32–1.35 only; v1.21 supports 1.33–1.36, cert-manager supported-releases table).
- Envoy Gateway v1.9 compatibility matrix: Kubernetes **v1.33–v1.36** tested, Gateway API **v1.6.1** compiled in (not v1.7.0). kind v0.33.0 defaults to node v1.37.0 → node image pinned to **v1.36.4** (digest from the kind release notes).
- kind ≥ v0.24 enforces NetworkPolicy in the default CNI (kindnet + kube-network-policies; release notes) → no CNI change; enforcement still to be proven by a deny test.
- Envoy Gateway `install.yaml` 4 MB, `cert-manager.yaml` 1 MB → client-side apply exceeds the 256 KB last-applied annotation; `apply --server-side` needed.
- Envoy Gateway creates a `LoadBalancer` Service per Gateway; kind has no LB → NodePort with fixed ports. Host port mappings are fixed at cluster creation.
- NetworkPolicy matches IPs, not names: ExternalName Services don't help; egress to host deps needs an `ipBlock` for `host.docker.internal`.
- Measured from a pod (owner, 2026-12-07): `host.docker.internal` → `192.168.65.254` (IPv4 only); `postgres`/`redis`/`rabbitmq`/`qdrant` are CNAMEs to it; CoreDNS Service `10.96.0.10`, pods `k8s-app=kube-dns` in `kube-system`; docker network `kind` = `172.18.0.0/16` (+ unused IPv6 range).

#### Decisions (approved by the owner 2026-12-05)

1. **Exposure:** re-create kind with host 8080 → 30080 (HTTP) and 8443 → 30443 (HTTPS); Envoy proxy Service = NodePort with fixed ports — alt. one port only (no HTTP→HTTPS redirect), cloud-provider-kind (extra host process).
2. **Install of Envoy Gateway / cert-manager:** `deploy/k8s/platform/install.sh` — pinned release URLs, sha256 check, `apply --server-side`; Gateway API CRDs only from the Envoy Gateway bundle — alt. vendoring (+5 MB, unreviewable diffs), Helm (decision 4 of P9).
3. **Validation of our CRs:** `kubectl apply --dry-run=server` on the cluster (CRD schema + CEL); `k8s:validate` uses kubeconform `-ignore-missing-schemas` for the new overlay.
4. **Entry point:** after P10.2 the API Service is `ClusterIP`; all external traffic through Envoy; k6 → `https://localhost:8443` with `insecureSkipTLSVerify` (self-signed CA, `LAB:`).

#### Plan

- [x] **P10.0 Cluster re-creation** — `deploy/kind/cluster.yaml`: second mapping 8443 → 30443, node image pinned v1.36.4; redeployed by the owner 2026-12-07 (nodes v1.36.4, smoke k6 0 / 3002 failed); `deploy.sh` now checks the Secret's shape (two bring-up failures from hand-typed values). Post-deploy probes/HPA/`up` not reported — `docs/progress/kubernetes.md` → P10.0.
- [x] **P10.1 Services / DNS / kube-proxy + NetworkPolicy** — `deploy/k8s/shared/network-policies.yaml`: default deny in `movies`; ingress api ← kind nodes (NodePort SNAT; Envoy from P10.2) + monitoring, worker ← monitoring; egress DNS + `192.168.65.254/32` on per-process ports. Proven 2026-12-07 (owner): foreign pod and wrong-port/internet egress time out, fresh pods start under the policies, k6 0 / 3001 failed — `docs/progress/kubernetes.md` → P10.1.
- [x] **P10.2 Envoy Gateway** — done 2026-12-07 (owner): `install.sh` (v1.9.4, sha256, server-side apply), `deploy/k8s/gateway/` (Gateway + EnvoyProxy in `gateway`, HTTPRoute in `movies`), api Service → ClusterIP, Envoy NodePort 30080 (patch, `externalTrafficPolicy: Cluster`), `api-ingress` = agent + Envoy pods only. Cutover gap ≈ 2 s for new connections, invisible to keep-alive k6 (0 / 18001); via Envoy 0 / 3002 failed — `docs/progress/kubernetes.md` → P10.2.
- [x] **P10.3 TLS** — done 2026-12-07 (owner; commits `2588033`, `50e0307`, `8213cad`): cert-manager v1.21.3, local CA → `movies-tls`, `https` listener on host :8443, `http` = 301 redirect only, k6 via HTTPS. k6 0 / 18001 failed for HTTPS, redirect and in-place renewal; deleting the Secret under load → 8 × 5xx in ~70 ms (delete ≠ rotate) and exposed an invalid Service patch (fixed: complete ports) — `docs/progress/kubernetes.md` → P10.3. Plan as approved below.
  - facts: `cert-manager.yaml` v1.21.3 1.03 MB, sha256 `c04a51295adda2b1a775146751f973e787190778c7f35180861d9678876e5c74` (= GitHub asset digest, re-computed locally); 6 CRDs, namespace `cert-manager`, Deployments `cert-manager`, `cert-manager-cainjector`, `cert-manager-webhook` (images `quay.io/jetstack/*:v1.21.3`, tags). Installed HTTPRoute CRD (experimental) allows redirect codes 301/302/303/307/308, default 302 (standard channel: 301/302 — my understanding, unchecked). k6 cannot trust a custom CA (unchecked in k6 docs) → `--insecure-skip-tls-verify`.
  - decisions: (1) `install.sh` + cert-manager component (same pin/sha256/server-side apply), wait for the 3 Deployments; a first Issuer apply may hit the webhook before it serves → re-apply. (2) PKI in `gateway` (`deploy/k8s/gateway/pki.yaml`): Issuer `selfsigned` → Certificate `movies-ca` (isCA, ECDSA P-256, 10 y) → Issuer `movies-ca` (namespaced, not ClusterIssuer) → Certificate `movies-tls` (dnsNames `localhost`, ipAddresses `127.0.0.1`, 90 d); explicit Certificate, not cert-manager's gateway-shim. (3) listener `https` 443 `Terminate` with `movies-tls`, `allowedRoutes` = `movies`; EnvoyProxy patch + `443 → 30443`; listener `http` `allowedRoutes: Same`, only the platform route `gateway/http-to-https` (`RequestRedirect` scheme https, port 8443 — host port ≠ listener port, `LAB:`; 301, standard-channel only; 301 may turn POST into GET — documented, no HSTS). (4) no-gap order: app route on both listeners first, then detach from `http` + redirect. (5) `package.json` `k6:rollout`/`k6:hpa` → `BASE_URL=https://127.0.0.1:8443` + `--insecure-skip-tls-verify`. (6) chain proven with `curl --cacert` (public `ca.crt` exported to `$TMPDIR`); never add the CA to the macOS keychain.
  - steps: a `install.sh` (cert-manager; Envoy Gateway re-apply = no-op) · b `pki.yaml` + `https` listener + patch 443 + route on both listeners → both Certificates Ready, `openssl s_client` (issuer, SAN), `curl --cacert` 200, without it curl exit 60, :8080 still 200, k6 HTTPS 0 failed · c redirect + route on `https` only + `package.json` → `curl -si http://127.0.0.1:8080/v1/movies` 301 with `Location: https://127.0.0.1:8443/v1/movies`, `npm run k6:rollout` 0 failed · d rotation: `kubectl -n gateway delete secret movies-tls` under k6 → reissued, new serial, Envoy reloads via SDS without restart, 0 failed.
- [x] **P10.4 Envoy metrics** — done 2026-12-07 (owner; commits `cecbdb6`, `469f4f2` + docs): job `envoy` in the agent, Q1 all traffic via Envoy (A≈B≈C≈100/s), Q2 Envoy-local 5xx = 503 `NC` `cluster_not_found` while the listener Secret is missing, Q3 TLS panels + `EnvoyCertExpiringSoon` (< 20 d); findings: `kubectl logs` loses access-log lines under load (rotation), k6 over TLS is HTTP/2 — `docs/progress/kubernetes.md` → P10.4. Plan as approved below.
  - questions it must answer: (Q1) does all external traffic pass Envoy (Envoy downstream rate ≈ upstream rate ≈ app `http_requests_total` under k6; kubelet probes hit pods directly)? (Q2) which 5xx are Envoy's own (local reply) vs the api's — downstream minus upstream 5xx, + access-log `response_code`/`response_flags` (answers the P10.3 d1 code); (Q3) TLS seen by the edge: handshakes, handshake errors, days until cert expiry before/after a renewal. The P10.2 cutover hypothesis cannot be re-checked retroactively (would need a new cutover); P10.5 canary is the next chance.
  - facts to confirm first (my understanding, unchecked): Envoy Gateway proxy exposes `/stats/prometheus` on container port 19001; stats labels `envoy_cluster_name`, `envoy_response_code_class`, `envoy_http_conn_manager_prefix`; `envoy_server_days_until_first_cert_expiring` exists; one Envoy cluster per HTTPRoute rule (if weighted backendRefs share one cluster, P10.5 can't split by Envoy cluster stats → app metrics per Deployment).
  - decisions proposed: (1) discovery `role: pod` in `envoy-gateway-system`, keep label `gateway.envoyproxy.io/owning-gateway-name=movies` + the metrics port (explicit, like `movies-pods`) — alt. `prometheus.io/*` annotations (generic, any annotated pod). (2) RBAC: Role + RoleBinding (pods get/list/watch) in `envoy-gateway-system` — alt. ClusterRole (broader). (3) `metric_relabel_configs` keep-list (downstream rq/cx, upstream rq/cx/timeouts/retries, listener SSL, cert expiry, `envoy_server_live`); raw series count measured once before filtering. Job name `envoy`, labels `pod`/`node`. (4) Grafana row "Edge — Envoy (P10)" in `movies-api.json`: rps by class downstream vs upstream, p99 `envoy_http_downstream_rq_time`, connections, TLS handshakes/errors. (5) One alert `EnvoyCertExpiringSoon` (days < 20 — corrected in step e: cert-manager renews at 30 d left, so < 30 would fire before every normal renewal) + promtool test; error-rate alerts at the edge deferred.
  - steps: a confirm facts on the pod (owner) · b scrape + RBAC + keep-list → targets up, series count · c Q1 under `npm run k6:rollout` · d Q2: one 404 (upstream 4xx) and the d1 Secret-delete repeated (local-reply 5xx, code + flags) · e Q3 + dashboard row + alert test.
  - files: `deploy/k8s/monitoring/{prometheus.yml,rbac.yaml}`, `observability/grafana/dashboards/movies-api.json`, `observability/prometheus/rules/` + `tests/`. No new dependencies; NetworkPolicy unaffected (no policies in `monitoring`/`envoy-gateway-system`).
- [x] **P10.5 Canary** (done 2026-12-08 except step d, deferred; results `docs/progress/kubernetes.md` → P10.5) — `movies-api-canary`, HTTPRoute weights 90/10 under k6; split from Envoy metrics. **Plan proposed 2026-12-07, approved by the owner 2026-12-08 (decisions 1–5 as proposed).** Step a files written 2026-12-08 (policies `component In (api, api-canary)`; agent: job `movies-api` for both, label `track` stable/canary) — applied by the owner 2026-12-08 under k6 `rollout.ts`: 0 / 18001 failed, both policies show the `In (api, api-canary)` selector, `count by (track) (up{job="movies-api"})` = stable 2, all kind targets up (old series without `track` stale after the agent restart).
  - facts (repo): stable Deployment selector `{name: movies, component: api}` is immutable; Service `movies-api`, HPA (scale selector), PDB, topology spread and NetworkPolicies `api-ingress`/`api-egress` all select the same pair; agent relabel keeps `api;http` → job `movies-api`; `movies-config` is generated with a hash suffix in the `shared` component (only resolvable inside a kustomization that includes it). Unchecked: whether EG renders weighted backendRefs of one rule as ONE Envoy cluster (then Envoy stats can't split by version — check `envoy_cluster_name` after step b); Gateway API: a weighted backendRef that doesn't resolve gets HTTP 500 for its share (spec; EG behavior unchecked).
  - decisions proposed: (1) canary pods `component: api-canary` + `track: canary` — not `component: api` + extra label: that would overlap the stable selector → stable Service sends to the canary (split wrong), HPA averages canary CPU, PDB counts it. Cost: NetworkPolicies select `component In (api, api-canary)`, relabel maps both to job `movies-api` + label `track` (stable/canary) so existing alerts/SLOs include canary errors. (2) overlay `deploy/k8s/canary/` = `shared` component + Deployment `movies-api-canary` (replicas 1, no HPA/PDB) + Service `movies-api-canary`; applied separately after `deploy.sh`. (3) routing in `deploy/k8s/gateway/http-route.yaml`: rule A header `x-canary: always` → canary only (smoke before any weight); rule B weights stable/canary, steps 100/0 → 90/10 → 50/50 → 100/0. Order: canary Ready before its backendRef appears; weight 0 before deleting it. (4) "bad canary" without code: `PG_STATEMENT_TIMEOUT_MS=1` on the canary only — hypothesis: list/by-id queries time out → 5xx while `/readyz` (trivial query) still passes; measured via the header route first; if it yields no errors → owner decides (app fault switch = code change). (5) measure: per-track app RED (`sum by (track)`), Envoy cluster stats if split, access log streamed (`upstream_host` → pod IP → track) for the rollback time (weight 0 apply → last canary request).
  - step b done 2026-12-08 (owner): `deploy/k8s/canary/` (Deployment `movies-api-canary` ×1 + Service, same hashed ConfigMap and image as stable) + header rule appended to the HTTPRoute (stable keeps `rule/0`). k6 `rollout.ts` on stable 0 / 18001 failed during the apply; `x-canary: always` → 200 from the canary pod (canary log), Envoy cluster `httproute/movies/movies-api/rule/1` = 21 (= the header requests) → one Envoy cluster per rule confirmed. Findings: (1) kubelet probes ARE counted in `http_requests_total` (canary idle = 36 / 2 min = readyz 24 + healthz 12) → split/error queries filter `route=~"/v1/.*"`; (2) route status keeps a stale parent `http` (`Accepted=False NotAllowedByListeners`, observedGeneration 2 vs generation 4) from P10.3 step b — EG did not prune it; harmless, `https` parent Accepted; (3) Envoy's `x-request-id` ≠ app `requestId` (app always generates its own, `src/app.ts` `genReqId`) → Envoy access log and app log are not joinable by request id (open item, no code change); (4) `kubectl diff -k deploy/k8s/gateway` exit 0 after apply (the `http-to-https configured` was one-off).
  - step c done 2026-12-08 (owner): weights 90/10 on rule 0 applied under k6 `rollout.ts` → 0 failed (two runs, 0 / 18000 on the second); per-track share (probes and `/v1/metrics` excluded) plateaus at ≈ 0.9 / 0.1 on the graph. EG renders both weighted backendRefs as ONE Envoy cluster (`rule/0`, `envoy_cluster_membership_total` = 3: 2 stable + 1 canary) → Envoy stats cannot split by version; the split is read from app metrics by `track` only. Short-window readings were off (7.3 % with a `[1m]` window that straddled the apply; 11.8 % from an `increase[2m]` evaluated after k6 ended, ≈ 30 s of traffic) — per-series extrapolation + unaligned scrapes; read the plateau or a window fully inside the run.
  - step d DEFERRED by the owner 2026-12-08 (manual multi-terminal flow too error-prone). Resting state committed: canary weight 0 in `http-route.yaml` (header rule only), canary config unchanged. When resumed: one script (`deploy/k8s/canary/drill.sh` — streams the Envoy log, patches 10 → 0 on a timer, prints the rollback time) + `k6:rollout`; bad canary = `env PG_STATEMENT_TIMEOUT_MS=1` on the canary (hypotheses: by-id 5xx, list partly served from Redis, `/readyz` may fail → rollout stalls). Open: "canary error budget observed" (phase verification).
  - steps: a NetworkPolicy + relabel for `api-canary` (no-op for stable; verify stable unchanged) · b canary overlay, header route → `curl -H 'x-canary: always'` hits canary pod (access log), stable k6 0 failed · c 90/10 under `k6:rollout` → split ≈ 10% per track · d bad canary at 10%: overall error ≈ 0.1 × canary error, burn-rate panels; rollback to 0 under k6, measure time · e docs.
- [x] **P10.6 Edge timeouts / retries / rate limit** (done 2026-12-08; results `docs/progress/kubernetes.md` → P10.6) — `BackendTrafficPolicy`: retry GET vs retry PATCH (amplification); local rate limit (no Redis). **Plan proposed and approved by the owner 2026-12-08 (decisions 1–6 as proposed).**
  - facts (repo): app budgets — PG `statement_timeout` 2 s (`PG_STATEMENT_TIMEOUT_MS`), RAG search deadline 5 s, RAG answer 30 s, review 30 s (`src/modules/rag/rag-deadlines.ts`), agent turn 45 s / run 150 s (`src/config/agent.ts`); Node `server.requestTimeout` not set in `src/server.ts` (Node default 300 s — my understanding). Write routes: `POST /v1/movies` (not idempotent: a retry = a duplicate row), `PATCH/DELETE /v1/movies/:id` (PATCH without `If-Match` re-applies and bumps `version` + outbox row per attempt), `POST .../review`, `/v1/rag/answer`, `/v1/agent/ask` (billable / slow). Client IP is lost at the edge (`x-forwarded-for` = kind node IP, P10.4 finding 3) → edge per-IP limits are impossible here; app limiter (P7.5, Redis) is per-IP + global.
  - facts to confirm in step a (my understanding, unchecked): Envoy's route timeout defaults to **15 s** when nothing sets it, and EG v1.9 leaves it at that → `POST /v1/agent/ask` (warm turn ≈ 22 s, P8.3) and slow `/v1/rag/answer` would already get **504 from Envoy** while the app keeps working (or aborts on client close — RAG does, agent unchecked). EG v1.9 `BackendTrafficPolicy` fields `retry` (numRetries, retryOn.triggers / httpStatusCodes, perRetry.timeout, backOff), `rateLimit.type: Local`; `targetRefs` with `sectionName` = HTTPRoute rule name (rule `name` is Gateway API v1.2+) — EG support unchecked. HTTPRoute `timeouts.request` / `backendRequest` (standard channel) honored by EG.
  - decisions proposed:
    1. **Timeouts in the HTTPRoute (`timeouts.request`, portable Gateway API); retries and rate limit in `BackendTrafficPolicy` (EG-specific)** — alt. everything in BackendTrafficPolicy (one place, less portable); HTTPRoute `retry` (GEP-1731, experimental, EG support unchecked).
    2. **Rules split by method/path** so policy can differ: `reads` (GET `/v1/movies*`, `/v1/review-jobs*`) — retries allowed; `slow` (`POST /v1/rag/answer`, `/v1/agent/ask`) — long timeout, no retries; `default` (everything else incl. writes) — short timeout, no retries. Canary weights repeated in each rule (cost: three places to patch; the drill script patches all). Policy per rule via `sectionName`; fallback if EG rejects it: separate HTTPRoutes. New rules are appended → Envoy cluster indices of existing rules unchanged.
    3. **Timeout values: edge = backstop, app deadline fires first** (typed error + metrics, P7): default 10 s (> 2 s statement timeout), slow 160 s (> agent run 150 s; RAG 30 s fits), reads 10 s. Hypotheses until measured; documented.
    4. **Retries on `reads` only**: 2 retries, triggers `connect-failure`, `reset`, HTTP 503, per-try timeout 3 s, retry on another host if EG exposes it (unchecked). Never on writes — proven by drill d. **Changed 2026-12-08 (owner-approved): status codes 500, 502, 503** — the app answers PostgreSQL failures (statement_timeout) with a generic 500, so 503-only would never fire for the bad canary; cost: a 500 from a real bug on GET is retried too (bounded, idempotent). Backoff 25–250 ms. File `deploy/k8s/gateway/backend-traffic-policy.yaml` (in the gateway kustomization = resting state).
    5. **Local rate limit** on `default` + `reads`, one global bucket per Envoy replica (1 replica now; N replicas = N × limit, documented `LAB:`), value 300 req/s (above the 100 req/s k6 baseline); app limiter stays the authority for billable endpoints (per-IP, Redis, global across replicas).
    6. **Every drill is one script** `deploy/k8s/gateway/drills/p10-6-<name>.sh` run by the owner: starts k6 in the background, does the timed actions (`kubectl patch`, psql lock, pod kill), streams the Envoy access log to a file, prints the counts at the end. No multi-terminal flows.
  - steps:
    a. **facts + current timeout** (script `p10-6-facts.sh`): Envoy route config via admin `config_dump` (port-forward 19000 → route `timeout`, retry policy), one timed `POST /v1/agent/ask` via Envoy (needs Ollama) → 504 at ≈ 15 s or not; `kubectl explain`-style dry-run of a BackendTrafficPolicy with `sectionName`.
       **Done 2026-12-08 (owner):** all plan fields exist in the installed CRDs (HTTPRoute `rules[].name` + `timeouts`, BackendTrafficPolicy `targetRefs[].sectionName` = HTTPRoute rule name, `retry`, `rateLimit.local`, `timeout.http`); the dry-run policy was accepted (schema/CEL only). Envoy route config has **no `timeout` and no `retry_policy`** on any route. **`POST /v1/agent/ask` via Envoy → 504 after 15.05 s, body `upstream request timeout` (Envoy local reply); the api logged `request aborted` at 14.99 s → 499** (agent cancelled via the request signal). → Envoy's 15 s default applies; since P10.2 every request > 15 s (agent, slow RAG answers ≤ 30 s) has been cut at the edge — a regression of the cutover, unnoticed because no slow endpoint was exercised through Envoy. Envoy access-log line not captured by the script (stream started 1 s before, nothing matched — cause unknown).
       **Precedence finding for step b:** Gateway API orders matches by path specificity first, then method, then header count. Rules with longer paths or a method (`reads`, `slow`) would outrank the `x-canary` rule (path `/` + header) → the header rule must mirror each path/method match plus the header.
    b. **timeouts + rules split** → re-run of the agent call: no edge 504 before the app deadline; k6 `rollout.ts` 0 failed during the apply; Envoy cluster names recorded.
       **Done 2026-12-08 (owner, `drills/p10-6-b-timeouts.sh`):** route applied at +30 s under k6 → **1 × 5xx / 18001 at 30.44 s = the apply moment** (code not captured — the script did not stream the access log; hypothesis: new clusters `rule/2`, `rule/3` referenced by the route before they were warm → 503 NC, as in P10.4 Q2; the P10.5 route changes that added no cluster had 0). Envoy: `rule/0` 10s, `rule/2` (reads) 10s ×2 matches, `rule/3` (slow) 160s ×2; EG orders the `canary-header` matches before their non-header twins (precedence as designed); rule names do not change cluster names (still `rule/<index>`). **Agent via Envoy: 200 after 39.4 s** (no k6; was 504 at 15 s) → timeout fix proven. Under k6 the same call returned the app's own `503 DEPENDENCY_UNAVAILABLE` after 108.6 s (retryable model error; no warn/error log line found — hypothesis: CPU contention with k6 + kind on the same machine pushed model turns past the 45 s turn timeout; not investigated further). Header route: `ResolvedRefs=False BackendNotFound` + 500 for `x-canary` requests while the canary had been deleted (unresolved backendRef → 500 for that rule, weighted rules with weight 0 unaffected); after re-applying `deploy/k8s/canary` → 200. `http-to-https configured` again on apply (diff was empty earlier — recurring, harmless, cause unknown). k6 `…07-48-21-804Z-rollout-p10-6-b.json`.
    c. **retry GET** — reuses the deferred P10.5 d (bad canary, `PG_STATEMENT_TIMEOUT_MS=1`, weight 10): k6 without retries → client errors ≈ 0.1 × canary error rate; same with the `reads` retry policy → client errors ≈ 0, app canary errors unchanged, upstream rq > downstream rq (retry load = amplification measured: `envoy_cluster_upstream_rq_retry`). Closes P10.5 d's "error budget" + rollback time.
       **Done 2026-12-08 (owner, `drills/p10-6-c-retry-get.sh`, two runs; P10.5 d closed).** Bad canary Ready (`/readyz` passes at 1 ms); smoke via header 10/10 × 500 (list too — not served from Redis).
       - Run 1 (`…08-05-05-889Z-rollout-p10-6-c.json`): phase A (weight 10, no retries, 90 s) client 5xx **543 / 9032 (6.0 %)**, all from upstream; phase B **retries = 0** although the policy was `Accepted` → `config_dump`: `retry_on: connect-failure,reset` + `retriable_status_codes [500,502,503]` — Envoy ignores the code list without the `retriable-status-codes` trigger (CRD doc says so). Fixed in `backend-traffic-policy.yaml`. Access log of run 1: canary **1809 / 30013 lines = 10.05 % of the 180 s at weight 10** (split exact; EDS: each backendRef is a locality `…/backend/N` with `load_balancing_weight` = route weight, endpoints weight 1, weight-0 backend absent; LB `least_request` + `locality_weighted_lb_config`); canary answered **808 × 200 + 1001 × 500 → 55 % error rate** (by-id/list sometimes finish within the 1 ms statement timeout) — so the "6 %" was 10 % share × 55 % errors, not a wrong split.
       - Run 2 (`…08-15-29-495Z-rollout-p10-6-c.json`): A client 5xx **315 / 9035 (3.5 %)**, retries 0; B (retries) client 5xx **2 / 9049**, **retries 524**, upstream rq 9572 vs client rq 9049 (+523 = +5.8 % load on the backends), **upstream_rq_5xx = 1** — Envoy's upstream 5xx counter does not include retried attempts (observed; mechanism not checked), so edge 5xx counters hide what retries absorbed; `upstream_rq_retry` and the app's per-track metrics still show it. k6 5xx 317 total, all in phase A (30.3–120.2 s); p99 38.6 ms / max 183 ms vs ≈ 13 ms baseline (backoff 25–250 ms on retried requests).
       - Rollback (both runs): last request to the canary started 53–78 ms after the timestamp taken *before* `kubectl patch` → propagation shorter than the patch command itself; 1 canary request after the timestamp.
       - Findings: (1) **retries hide a bad canary from clients and from edge 5xx** — canary analysis must use app metrics by `track` (or `upstream_rq_retry`), never client error rate alone; (2) EG adds `retry_host_predicate: previous_hosts` (+ `host_selection_retry_max_attempts: 5`) → a retry goes to another pod (answers the plan's "unchecked"); (3) a policy can be `Accepted` and still do nothing — verify behavior (`config_dump`, counters), not status.
    d. **retry PATCH amplification (lab-only temporary policy on `default`)**: script holds a row lock on one seeded movie via `psql` (`SELECT … FOR UPDATE; pg_sleep(1.5)`), per-try timeout 0.5 s, one `PATCH` without `If-Match` → expected `version` +3 and 3 outbox rows for one client request; with `If-Match` → the first attempt commits, retries get 412 → **the client sees 412 for its own successful write**. Policy removed after. Writes to the local DB (one seeded row; version bumps are not rolled back — `LAB:`); needs owner approval to run.
       **Done 2026-12-08 (owner-approved DB write, `drills/p10-6-d-retry-patch.sh`; movie `b8e7b4b1-…`, `psql nebula`).** Timing as run: lock 1.5 s, PATCH +0.3 s, lab policy on `default` per-try 200 ms, backoff 25–50 ms, 2 retries (removed on exit).
       | run | client | `version` | outbox rows | edge attempts / retries / per-try timeouts |
       | --- | --- | --- | --- | --- |
       | 0 control, no policy | 200 after 1.21 s | +1 | +1 | 1 / 0 / 0 |
       | 1 retries, no `If-Match` | **504 after 0.66 s** (`upstream request timeout`) | **+3** | **+3** | 3 / 2 / 3 |
       | 2 retries, `If-Match: "5"` | **504 after 0.64 s** | +1 | +1 | 3 / 2 / 3 |
       - Run 1: **one client request = three committed writes** (+3 versions, 3 invalidation events) and the client was told it failed. The app does not cancel the transaction when the caller goes away (`updateMovie` has no abort signal) — every abandoned attempt stays queued on the row lock and commits on release.
       - Run 2: optimistic concurrency limits the damage to exactly one write (attempts 2–3 re-evaluate `version = 5` after the lock → 0 rows → 412, never seen by the client). The client still got 504; its natural retry with the same ETag would now get **412 for its own successful write** (row is at version 6) — the client cannot tell "lost" from "applied".
       - App log: all 6 retried attempts logged `request aborted` (`statusCode` null, ≈ 200 ms) although each committed → access logs of aborted requests do not mean "nothing happened".
       - Conclusion: edge retries only on idempotent routes (`reads`); writes need app-level idempotency (an `Idempotency-Key` stored with the result, or the client's ETag + re-read on 504/412) — not implemented (`LAB:` open item); `If-Match` turns duplicates into 412s but does not tell the client the outcome.
    e. **local rate limit**: k6 at 400 req/s → ≈ 100/s 429 from Envoy (`x-envoy-ratelimited`?), app sees ≤ 300; contrast with the app limiter on `/v1/rag/answer`.
       **Done 2026-12-08 (owner, `drills/p10-6-e-ratelimit.sh`; decision 5 changed to option A: resting 1000 req/s on `reads` + `default`, drill lowers `reads` to 300).** k6 400 req/s × 2 min (`…08-34-19-719Z-rollout-p10-6-e.json`): over 121 s client 2xx **299/s**, 4xx **96/s**, reached the api **300/s** exactly; Envoy `http_local_rate_limit.rate_limited` 11703 = k6 non-2xx 11702 (+1 probe curl); access log 11691 × `429` with `response_flags` **`RL`** (12 lines lost by the stream); first 429 at **2.98 s** = initial full bucket (`max_tokens` 300) drained at 100/s deficit → burst = `max_tokens`. 429 from Envoy: `text/plain` body `local_rate_limited`, headers `x-ratelimit-limit: 300`, `x-ratelimit-remaining: 0`, `x-ratelimit-reset: 0`, **no `Retry-After`** (app limiter: JSON `RATE_LIMITED` + `Retry-After` → two 429 contracts for clients). Restored to 1000 on exit.
       - Findings: (1) **one token bucket per Envoy route = per match, not per rule** — `config_dump` shows buckets 300, 300 (two matches of `reads`) and 1000 (`default`); 20/20 `GET /v1/review-jobs/<unknown>` → 404 while the `/v1/movies` bucket was empty → effective limit of a rule = limit × number of matches; (2) **`x-canary` bypasses the edge limit** (no policy on `canary-header`; from config, not load-tested) — `LAB:` with the header being client-settable; (3) `slow` has no edge limit by design (app limiter, P7.5).
    f. docs (`kubernetes.md` → P10.6, edge vs app responsibility table — phase outcome).
  - files: `deploy/k8s/gateway/http-route.yaml`, new `deploy/k8s/gateway/backend-traffic-policy.yaml`, `deploy/k8s/gateway/drills/*.sh`; no app code, no dependencies, no schema. Optional: `load/k6` rate parameter if `rollout.ts` has none (checked in step e).

#### Phase plan (moved verbatim from `docs/learning/phases.md` → `current-phase.md`, 2026-12-05)

**Why.** Gateway API is the successor to Ingress with role-separated, portable routing; Envoy Gateway is a conformant implementation that exposes Envoy features (rate limits, retries, timeouts) declaratively.

**Prerequisites.** P9.

**Scope / exercises.**

- Service types, kube-proxy, DNS, NetworkPolicies (default deny, allow API → PG/Redis only).
- GatewayClass/Gateway/HTTPRoute; TLS termination with cert-manager (self-signed locally); HTTP → HTTPS redirect.
- Traffic splitting for canary (weights) under load; header-based routing.
- Edge timeouts/retries — and the danger of retrying non-idempotent `PATCH` (retry amplification); rate limiting.
- Envoy metrics in Prometheus.

**Expected outcomes.** Encrypted ingress, canary rollout procedure, documented edge vs app responsibility for timeouts/retries.

**Verification.** `curl`/k6 against TLS endpoint, canary error budget observed, NetworkPolicy deny verified.

---

### Phase 11 — AWS, Terraform, EKS and CI/CD (**closed with open items 2026-12-09**, owner decision; scope revised to "IaC + CD without a cloud"; moved back from `current-phase.md`)

**Closure (owner, 2026-12-09): P11.0–P11.7 done except the drills listed below; no AWS account, nothing paid.** Done: MinIO remote state with `use_lockfile` (lock 412 + restore from versioning proven), Envoy Gateway + cert-manager imported under OpenTofu (87 objects, no-change re-plan, drift / SSA-conflict drill), `infra/modules/platform` with `moved` (no recreate), ESO syncing a Moto Secrets Manager secret (update + outage/recovery drill), CI on GitHub Actions (`ci.yml`, green), CD chain encrypted plan → approval → apply of the saved plan → empty re-plan (`infra.yml`, green; artifact encryption and stale re-run drills done), docs: kind ↔ EKS mapping, managed vs self-hosted decision record (**accepted 2026-12-09**: RDS, ElastiCache, RabbitMQ in-cluster with P5.4b as prerequisite), cost estimate (≈ $313 / $214 per month, calculation only), destroy procedure — `docs/progress/cloud.md` §10–§13.

Open at closure (pick up as separate tasks):

1. **Destroy runbook not run** (`cloud.md` §13): predictions unchecked (namespace `external-secrets` leftover, ESO CRDs on uninstall, `moto-api/data.json`, `prevent_destroy` failure message).
2. **Drills not run:** P11.6 reject (first attempt: wrong run picked, `cancelled`); P11.5 deliberate red run; whether a newer pending `apply` supersedes an older one; stale-plan failure with a shared state.
3. ~~**trivy is report-only** in CI~~ → **gate built 2026-12-13** (owner: CRITICAL only, fixable only, on every PR/push): `ci.yml` job `image` + `.trivyignore` (entries need a reason and `exp:`); details `docs/progress/cloud.md` §7. First GitHub run 2026-12-14: red (cross-spawn → bumped; 4 nginx CVEs → `.trivyignore` until 2026-12-28), then green on PR #24 (`cloud.md` §7). ~~**Open:** nginx 1.30.7 image → digest bump~~ → **done 2026-12-14 (PR #28):** `nginx-unprivileged` had stopped releasing (last build 1.30.6, 2026-10-19); `movies-web` moved to the official `nginx:1.30.9-alpine-slim`, the four entries were removed (`cloud.md` §7). Not checked in kind yet: pod logs, CSP headers.
4. **Cost estimate prices partly unverified** (RDS us-east-1, NAT/NLB us-east-1 = Ohio assumed, IPv4, EBS, Secrets Manager); LLM/GPU cost not estimated; Amazon MQ quorum-queue support per deployment mode not checked.
5. **`LAB:` carried:** MinIO state holds secrets in plain text, no lifecycle for noncurrent versions, Helm chart pinned by version only, fake keys in `moto-credentials`, IAM not enforced, static plan passphrase (no KMS); `kubectl` co-owns `envoy-gateway` `.spec.replicas`; not verified from P11.4: `force-sync` vs backoff, fresh-cluster bootstrap via `install.sh` + import.
6. **Not emulated:** IAM enforcement, VPC/NAT/security groups, EKS (node groups, Pod Identity/IRSA, VPC CNI), RDS/ElastiCache/Amazon MQ, OIDC → AWS, ECR push.
7. Housekeeping: owner to delete `infra/envs/*/*.tfplan` (unencrypted, gitignored); branch `p11-session-25-save` pushed, not merged to `master`.

#### Status at closure (current 2026-12-08 → 2026-12-09; plan approved 2026-12-08)

- **P11.0 done 2026-12-08 (owner):** `infra/local/compose.yml` (+ `env.example`; `.env` generated with `openssl rand`, gitignored): Chainguard `minio` pinned by digest (`latest` of 2026-12-08 = MinIO `RELEASE.2026-12-07T00-10-36Z`, Chainguard builds from source; entrypoint `/usr/bin/minio`, user 65532 — the named volume worked, no permission issue), `motoserver/moto:5.2.7` (index digest, multi-arch; newest stable on PyPI/Docker Hub). OpenTofu 1.13.11 (Homebrew). Health: `/minio/health/live` and `/moto-api/` 200 (first `curl` 1 s after `up` got an empty reply — not ready yet).

- **P11.1 done (owner, 2026-12-08):** `infra/bootstrap/` (local state; aws provider 6.75.0 → MinIO): bucket `movies-tofu-state` + versioning created, re-`plan` = no changes (MinIO returns every bucket attribute the provider reads — no phantom drift). `infra/envs/kind/` on the S3 backend (`use_lockfile`), `terraform_data.drill` = v1 applied. **Lock drill passed:** while `apply` waited at its prompt, a second `plan -lock-timeout=0s` failed with `Error acquiring the state lock` — `PutObject` of the `.tflock` → **412 PreconditionFailed** (MinIO honours `If-None-Match`; SeaweedFS fallback not needed); Lock Info showed operation/host/time; after `no` the lock was released and `plan` passed. The `.tflock` version history records every lock as a PUT + DEL marker pair (apply held it 09:38:37 → 09:39:07); the rejected 412 attempt left no version. **Restore drill passed:** state v2 applied → `mc rm` (delete marker; `mc` = Chainguard `minio-client` pinned by digest, run in the compose network) → `mc cp --version-id <last PUT>` onto the same key → `plan` = no changes, same resource id. Not shown: the `plan` while the state was deleted (expected `1 to add` — applying it would have created a duplicate). `LAB:` no lifecycle rule for noncurrent versions.

- **P11.2 import done (owner, 2026-12-08):** option A (`kubernetes_manifest` + `for_each` import, field manager `movies-platform-install`, certgen Job outside Tofu). First plan had two phantom diffs in Deployment `envoy-gateway` (`1024Mi` vs server `1Gi`, `imagePullSecrets: []` vs absent) → normalized with a precondition. Apply: 87 imported, 87 changed (manifest written to state), drill destroyed; Deployment generations unchanged; re-plan = no changes. Details: `docs/progress/cloud.md` §4.

- **P11.2 drift drill done (owner, 2026-12-08):** `kubectl scale --replicas=2` → `kubectl Update scale` owns `.spec.replicas` → `plan` showed only `2 -> 1` → `apply` failed with an SSA field manager conflict (predicted). Owner chose manual revert (option a) over a temporary `force_conflicts = true` (applies to all 58 objects, risk of overriding HPA/cainjector) → `plan` = no changes; `kubectl` stays co-owner of `replicas`. `install.sh` header: fresh-cluster bootstrap only.

- **P11.3 done (owner, 2026-12-08):** `infra/modules/platform` (no inputs: versions/pins/normalizations coupled; output `import_ids`), root `envs/kind` = module call + root-only `import` + `moved` blocks. Plan `0/0/0` with 87 × `has moved to`; apply rewrote state addresses only; re-plan no changes. One caller → mechanics only, reuse comes with a second environment.

- **P11.4 sync works (owner, 2026-12-08):** owner approved provider `hashicorp/helm`, CRs via kustomize/kubectl, scope secret + IAM (no S3). ESO v2.15.0 custom endpoint confirmed in source + docs (`AWS_SECRETSMANAGER_ENDPOINT`). Release manifest rejected (namespace `default`, webhook TLS Secret would land in Tofu state) → `helm_release` chart 2.15.0 (`infra/modules/external-secrets`, version-pinned only, `LAB:`). `infra/envs/aws-emulated`: 5 added in Moto (secret, version, policy, role, attachment). ESO pods ready; `deploy/k8s/external-secrets-demo` applied: SecretStore Valid; ExternalSecret first `SecretSyncedError` (created before its store: 2 × `could not get secret data from provider` in the same second), synced by the controller's retry without intervention → Secret `eso-demo` = `hello-from-moto-v1` (pod → `host.docker.internal:5050` → Moto works).

- **P11.4 done (owner, 2026-12-08):** value update via Tofu → secret version `-/+` (immutable versions), ESO picked up `v2` within `refreshInterval`. Moto restart: ExternalSecret `SecretSyncedError`, Secret kept `v2`; `plan` = 5 to add with `v1` (the `-var` value lives only in state; recovery rebuilds code); new secret ARN after re-create; ESO recovered 120 s after `apply` because of exponential backoff (retries 1…128 s), not after 30 s; `force-sync` not proven (run after the sync). Details `docs/progress/cloud.md` §6.

- **P11.5 workflow green (2026-12-08):** `.github/workflows/ci.yml` (`667fbba`): node (tsc, `npm test`, `k6:typecheck`), promtool, kubeconform, image build + trivy (report only), tofu fmt/validate, `plan` for `aws-emulated` against a Moto service container with a local backend override (owner: option a). Actions pinned by SHA, images by digest, `contents: read`. PR #17 merged by the owner; all six jobs green (public GitHub API). `plan` = `5 to add` confirmed from the log (owner, session 26). Open: deliberate red run (format error), trivy gate after reading the first report. Details `docs/progress/cloud.md` §7.

- **P11.6 chain works (2026-12-08):** D3 revised to **B** (owner): a saved plan is bound to its state, so a CI plan cannot be applied to the owner's MinIO state; the whole chain runs in CI against a throwaway Moto, the owner applies the local environment by hand. `.github/workflows/infra.yml`: PR = plan only; `master` = plan encrypted with OpenTofu `TF_ENCRYPTION` (pbkdf2 + aes_gcm, secret `TOFU_PLAN_PASSPHRASE`) → artifact (1 day) → `apply` gated by Environment `moto-ci` (owner reviewer, `master` only) → sha256 check → apply of the saved plan → empty re-plan. Plan job moved out of `ci.yml`. Run 48093549409 (`c51e02d`, PR #18): all steps green, ≈4.5 min waiting for approval.

- **P11.6 drills (owner, session 26, 2026-12-08):** `5 to add` → `5 added` → `No changes` read from the log; downloaded artifact is encrypted (JSON envelope `encrypted_data`/`encryption_version`/`meta`, not a zip, no secret string); stale-plan re-run of only `apply` (attempt 2) applied the old plan again — as predicted: every apply starts from an empty state, so Tofu's stale check cannot fire; protection = 1-day retention + approval. Open: reject drill. Details `docs/progress/cloud.md` §8.

- **P11.6 reject drill not done (owner, 2026-12-09):** run order went wrong (`conclusion: cancelled`, no jobs); owner deferred it.

- **P11.7 docs done (2026-12-09):** `docs/progress/cloud.md` §10 kind ↔ EKS mapping, §11 managed vs self-hosted decision record (**accepted as proposed by the owner, 2026-12-09**), §12 cost estimate (calculation only, no AWS account, nothing paid; us-east-1, several prices unverified and marked).

- **P11.7 destroy procedure written (2026-12-09):** `cloud.md` §13 — demo CRs → `aws-emulated` → ESO only (`-exclude=module.platform`); platform not destroyed (`prevent_destroy`, only entry of the app); predictions listed, not run.

**Closed with open items (owner, 2026-12-09)** — list "Open at closure" above.

#### Revised scope — "IaC + CD without a cloud" (owner, 2026-12-08)

**No AWS account, no cost** (owner). The original scope below stays as the reference of what the cloud version would involve; this section is the plan that is executed.

Owner decisions (2026-12-08):

- Tools: **OpenTofu** (not Terraform), **MinIO** (S3-compatible state backend), **Moto** server (AWS API emulator, Apache-2.0, no account). Repository is public (GitHub Actions free).
- D1 = **a**: existing platform resources from `deploy/k8s/platform/install.sh` are brought under OpenTofu by `import`, the kind cluster is not re-created (where an import into the chosen resource type is impossible, say so before reinstalling anything).
- D2 = **a**: CI builds and scans the image only; no push to a registry (push to GHCR would publish the image).
- D3 = **b**: CD = CI publishes the `tofu plan` as an artifact + GitHub Environment with manual approval; `apply` is run by the owner locally. GitOps (Argo CD / Flux) is an optional later step. Self-hosted runner rejected: on a public repo a fork PR could run code on the owner's machine. **Revised at P11.6 (owner, 2026-12-08) → B:** plan → approval → apply of the same plan file in CI against a throwaway Moto (a CI plan cannot be applied to the owner's state); the owner still applies the local environment.

What emulation does **not** cover (record as open items, `LAB:` in code): IAM is not enforced (least privilege only described), no VPC/NAT/security-group networking, no EKS (kind stands in: no node groups, IRSA/Pod Identity, VPC CNI), no RDS/ElastiCache/Amazon MQ (paper decision record only), no OIDC → AWS. A green `plan` against Moto is not proof it works on AWS.

##### Facts checked before P11.0 (web search, 2026-12-08)

1. **MinIO: confirmed.** Community Docker images stopped 2025-10-23, community edition is source-only, repo in maintenance mode (announced 2025-12-03; security fixes case by case); last official image `RELEASE.2025-09-07T16-13-09Z` (per a mirror, unverified). Alternatives: Chainguard `minio` image (third-party build), build from source, SeaweedFS / Garage. **Owner decision (2026-12-08): Chainguard `minio` image, pinned by digest**; if the P11.1 lock drill shows no conditional-write support → SeaweedFS.
2. **OpenTofu `use_lockfile`: since 1.10** (official 1.10 docs; one vendor page says 1.8 — ignored). The lock is a `.tflock` object written with S3 conditional writes (`If-None-Match`): **the S3 store must support conditional writes**, otherwise locking silently doesn't lock — the P11.1 concurrent-plan drill is the proof for the chosen store.
3. **ESO custom endpoint: plausible, not confirmed.** A community setup points ESO at LocalStack via controller env vars for the Secrets Manager / STS endpoints; exact names not confirmed in official ESO docs, nothing found for Moto. Check at P11.4.

##### Steps

| Step | Scope | Proof |
| --- | --- | --- |
| P11.0 | `infra/local/compose.yml`: MinIO (or replacement) + Moto server, images pinned by digest; owner installs OpenTofu | `tofu version`; MinIO/Moto health |
| P11.1 Remote state | S3 backend → MinIO, `use_lockfile`, bucket versioning | two concurrent `tofu plan` → second fails on the lock; restore the previous state version from bucket versioning |
| P11.2 Platform under Tofu | providers `helm`/`kubernetes` (kind context) take over `install.sh` resources (cert-manager, Envoy Gateway, namespaces) via `import` | `plan` = no changes after import; drift drill: `kubectl` edit → `plan` shows it → `apply` restores |
| P11.3 Modules | `infra/modules/platform` + root `infra/envs/kind`; provider versions locked (`.terraform.lock.hcl`) | `validate`, `fmt -check`; no-change `plan` after the refactor (`moved {}`, no recreate) |
| P11.4 AWS-shaped resources via Moto | root `infra/envs/aws-emulated`: S3 bucket, IAM role + policy, Secrets Manager secret → External Secrets Operator in kind syncs it into a Secret | Secret appears in `movies`; `LAB:` IAM not enforced |
| P11.5 CI (GitHub Actions) | typecheck, `npm test`, `k6:typecheck`, `promtool test rules`, `k8s:validate`, image build + trivy, `tofu fmt/validate` + `plan` for `aws-emulated` (Moto service container); actions pinned by SHA, `permissions: contents: read` | green run on a PR; deliberate format error → red run |
| P11.6 CD (D3 = b) | plan artifact + GitHub Environment with manual approval; owner applies locally | approval gate visible on a run; applied plan = reviewed artifact |
| P11.7 Docs | `docs/progress/cloud.md`: kind ↔ EKS mapping, managed vs self-hosted decision record (RDS / ElastiCache / Amazon MQ), cost estimate from public price pages, destroy procedure | `tofu destroy` leaves nothing in Moto/MinIO (listed) |

Every `tofu apply`, `kubectl`, docker command is run by the owner.

Known risks: losing the MinIO bucket = losing state (Tofu forgets resources) → versioning + restore procedure in P11.1; state holds secrets in plain text in MinIO (`LAB:`).

#### Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-08)

##### Phase 11 — AWS, Terraform, EKS and CI/CD

**Why.** Learn how the same system maps to cloud primitives and how to manage infrastructure as reviewed, reproducible code.

**Prerequisites.** P9, P10.

**Scope.**

- Terraform fundamentals: remote state (S3 + locking), modules, `plan` review, drift.
- VPC (public/private subnets, NAT — cost aware), security groups, IAM least privilege, pod-level IAM (IRSA or EKS Pod Identity).
- EKS cluster + node groups; deploy P9/P10 manifests.
- Managed vs self-hosted comparison with a written decision: RDS PostgreSQL (+ read replica) vs StatefulSet; ElastiCache vs Redis in cluster; Amazon MQ vs RabbitMQ in cluster. Criteria: operations, failover, cost, observability.
- Secrets: AWS Secrets Manager + External Secrets (or equivalent).
- CI/CD: typecheck, tests, image build/scan/push (ECR), `terraform plan` on PR, manual approval for `apply`, deploy via OIDC (no long-lived keys).
- Budget alarms; destroy procedure after each session.

**Expected outcomes.** Reproducible cloud environment from code; documented cost per hour; a managed-vs-self-hosted decision record.

**Verification.** `terraform validate`/`plan` in CI; smoke tests and k6 against the cloud endpoint; `terraform destroy` leaves nothing billable.

> Safety: every `terraform apply`, `kubectl apply` and cloud action is run by the owner, never automatically by an assistant.

---

### Phase 12 — Auth: own sessions, roles admin/viewer (**closed with open items 2026-12-12**, owner; moved back from `current-phase.md`)

_Not in the original roadmap: added by the owner 2026-12-12 as the prerequisite for P13 (Angular UI). Decisions, threat model T1–T14, mechanism, verification table and open items: `docs/progress/auth.md`._

Owner decisions (2026-12-12): A1 own server-side sessions (OIDC possible later; replaces only the credential check); A2 roles admin/viewer, reads public; A3 users via CLI only (`npm run users:*`); A4 sessions in PostgreSQL (primary); A5 no BFF — the API issues the cookie, the UI calls `/v1/*` on the same origin. Approved: API contract change (movie writes → admin; review POST, RAG answer, agent → viewer+), migration `app_users` + `app_sessions` (prefixed: unrelated local `users` table), new env (`SESSION_*_SECONDS`, `AUTH_ALLOWED_ORIGINS`, `RATE_LIMIT_LOGIN_*`), npm scripts `users:*`. No new dependencies.

#### Steps
- [x] **P12.0** threat model + access matrix + schema proposal — `docs/progress/auth.md` (approved by the owner 2026-12-12)
- [x] **P12.1** migration `migrations/1797064918370_app_users_app_sessions.sql` (tables prefixed `app_` after a clash with an unrelated local `users` table — `auth.md` → Schema; applied by the owner 2026-12-12)
- [x] **P12.2** password module (`crypto.scrypt` N=2^15 r=8 p=3, OWASP-checked, ≈195 ms/hash measured) + CLI `users:create` / `users:set-password` / `users:disable` — committed `748df64`; integration tests green (owner, 2026-12-12)
- [x] **P12.3** sessions + `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/me`; login limiter `auth_login`; dummy hash; `FOR SHARE` against the disable race — code + unit tests (mutation-checked); route + integration tests green incl. the FOR SHARE race test (owner, 2026-12-12); live check done (owner, 2026-12-12); committed `8a01ed2`
- [x] **P12.4** `protect(role)` = CSRF `Origin` check + session + role, wired per the access matrix (movie writes admin; review/rag answer/agent viewer+; login/logout Origin if-present); rate-limit client bucket by `userId`; `userId` in access logs — code + unit tests done 2026-12-12 (assistant, mutation-checked); route tests (`route-protection.test.ts` + updated movies/movie-review/rag/agent tests) and integration tests (real admin session) written; route + integration tests green, `.env.example` names added (owner, 2026-12-12)
- [x] **P12.5** HTTP clients of protected routes get a session: `load/k6/lib/auth.ts` (k6 `version-bump`, `rate-limit`, `rag-answer`), `scripts/lib/auth-session.sh` (drills P3/P4 + kind P10.6), `verify-trace-e2e.ts` (session created in the test DB) — code done 2026-12-12 (assistant: `tsc`, `k6:typecheck`, `k6 inspect`, `bash -n`, helper failure paths offline); `npm run verify:trace` green (owner, 2026-12-12); k6 `version-bump` 30 s green with a session (owner, 2026-12-12: 12005 iterations, PATCH bump 0 failed; the first two runs failed in setup on credentials in env, not on code); drills themselves stay deferred to the end
- [x] **P12.6** `auth_logins_total{outcome=success|failure}` (no reason label: `/v1/metrics` is public, enumeration), `auth_sessions_cleanup_*`; worker deletes absolutely expired sessions in the retention loop (`src/workers/session-cleanup.ts`) — code + unit tests done 2026-12-12 (assistant); integration test `session-cleanup.int.test.ts` + route test assertions written; unit + route + integration tests green (owner, 2026-12-12)
- [x] **P12.7** live proof — `scripts/p12-auth-drill.sh`: `MODE=main` (raised login limit) and `MODE=limit` (default) all checks passed (owner, 2026-12-12; outputs `docs/perf/runs/p12-7-{main,limit}.txt`): fixation, CSRF, roles, cookie attributes, logout/disable, timing 196.5 vs 194.7 ms median, metric deltas, 401 × 10 then 429 × 4 with Retry-After. k6 login storm (T12) deferred to the end
- [x] **Closure** (2026-12-12) — `auth.md` (verified vs not, open items), `phases.md`, roadmap, `implementation-status.md`, `CLAUDE.md` "Current state"

#### Open at closure
See `docs/progress/auth.md` → "Open items": k6 login storm (T12); P3/P4/P10.6 drills with sessions not re-run; `/v1/metrics` reachable through Envoy (pre-existing, P10.2); per-IP login limit behind Envoy (`trust proxy`); no login-failure alert; no `users:list`/`set-role`; k6 `writeSummary` on a failed setup; OIDC not started.

### Phase 13 — Angular UI (**closed with open items 2026-12-12**, owner; moved back from `current-phase.md`)

_Not in the original roadmap: added by the owner 2026-12-12 after P12. Decisions with reasons, serving design (D1a–D4a), verification table and open items: `docs/progress/ui.md`; code conventions: `web/README.md`._

#### Decisions (owner, 2026-12-12) — one line each, reasons in `ui.md`

- **U1** scope v1: login/logout/`me`, list + details, admin status edit (`If-Match`), review request + polling; RAG/agent screens later.
- **U2** `web/` with its own package.json/lockfile; root `tsconfig.json` excludes `web`.
- **U3/U8** Angular 22.3 (standalone, zoneless) + Tailwind 4 + `@angular/cdk`, angular-eslint, Vitest; **no PrimeNG** (Q1: commercial license key) — option C.
- **U4** host: dev server `:4200` + proxy `/v1` → `:3000` (proxy forwards `Origin` unchanged).
- **U5** kind: nginx image behind Envoy, same origin `https://127.0.0.1:8443` (P13.8: D1a image, D2a `deploy/k8s/app`, D3a strict CSP, D4a revised — `/healthz`/`/readyz` stay with the API).
- **U6** unit tests in the sandbox; e2e (Playwright, owner-approved) and drills run by the owner.
- **U7** learning objective: browser security in practice, optimistic concurrency in a UI, async job polling.
- **Q2** API: list items gained `title`; list cache key `movies:v2:list:*`.
- **Q4** API: `GET /v1/auth/me` anonymous → `200 {user:null}` (was 401).

#### Steps

- [x] **P13.0** plan + approvals (2026-12-12)
- [x] **P13.1** scaffold `web/`, dev proxy, root tsconfig exclude, Tailwind + CDK, angular-eslint (lockfile re-sync for later deps: owner, see Blockers)
- [x] **P13.2** API layer: typed client, `ApiError`, interceptor (401 → login, no auto-retries)
- [x] **P13.3** auth: `AuthStore`, guards, `safeReturnUrl`, login page, header (owner: redirect checked; e2e OK)
- [x] **P13.4** list (keyset "Load more", sort in URL) + details (owner e2e OK; Q2 API change)
- [x] **P13.5** admin edit with `If-Match` / 412 conflict flow (owner e2e OK, two tabs)
- [x] **P13.6** review request + GET polling with backoff/jitter (owner e2e OK)
- [x] **P13.7** e2e + browser-security checks (owner, 2026-12-12) — Playwright `web/e2e/ui.spec.ts` OK; `scripts/p13-ui-drill.sh` 0 failed (U1–U6); route tests `src/routes/{auth,movies}.test.ts` + int test `movies.int.test.ts` passed
- [x] **P13.8** static build behind Envoy in kind — files written (CI job `web` + UI image scan, `web/Dockerfile`, `web/nginx/`, `deploy/k8s/app/web.yaml`, NetworkPolicy `web-ingress`, HTTPRoute `movies-web`, `movies-api` default → `/v1` + probes, `deploy.sh`, drill + Playwright edge mode); applied on kind 2026-12-12 (owner): gateway apply under `k6:rollout` 0 failed, edge drill + e2e green after API image tag `p13.8` (kind had run pre-P12 `p9.5`)
- [x] **Closure** (2026-12-12) — `ui.md` (verification, open items), `phases.md`, roadmap, `implementation-status.md`, `CLAUDE.md` "Current state"

#### Open at closure
See `docs/progress/ui.md` → "Open items": canary (`deploy/k8s/canary/`) still on API image `p9.5` until re-applied; web pod resources unmeasured; same-tag `movies-web` rebuild needs `rollout restart`; CI job `web` green on PR #24 (2026-12-14; UI image gate green with 4 accepted nginx CVEs); per-test e2e/edge-drill output and the `movies-web` trivy result not recorded; `web/e2e/` not covered by ESLint; RAG answer / agent screens (U1 later iteration); the P10 "5xx at a cluster-adding route apply" did not reproduce in one run (not closed).

### Phase C — Backup + PITR (**closed with open items 2026-12-14**, owner; moved from `current-phase.md`)

_Not in the original roadmap: chosen by the owner 2026-12-14 ("C"). Results, findings and drill logs: `docs/progress/backup.md`; how-to: `docs/backup-restore.md`._


Goal: prove RPO (bounded by `archive_timeout`), measure RTO for the ~1 GB cluster, and prove a backup restores. A replica is not a backup (a `DROP` replicates in ms); PITR = base backup + archived WAL replayed to a target time. Details and results: `docs/progress/backup.md`.

**C0 found pgBackRest already in place** (owner's setup: stanza `demo`, repo `~/software/postgresql/pgbackrest`, `retention-full=2`, `archive_command = pgbackrest … archive-push %p`, `archive_timeout=60`, 249 segments archived, 0 failed). **Option A (owner, 2026-12-14):** pgBackRest stays the system of record (`archive_command` untouched); the restore mechanism is studied natively (`pg_basebackup`, `recovery.signal`, `recovery_target_time`, `restore_command`) and compared with `pgbackrest restore`. No app code, migrations or npm dependencies.

Decisions: **D1** (revised) the archive is pgBackRest's repo; native base backups go to `~/pg-backup/` outside the repo (LAB: same disk as the data — a disk loss takes both). **D2** `archive_mode = on` (already). **D3** no primary restart needed so far (`archive_command`/`summarize_wal` are reloadable). **D4** restores go to a throwaway cluster on :5440; the primary and the app are never touched by a drill.

- [x] C0 recon — `scripts/c0-backup-recon.sql` → `docs/perf/runs/c0-backup-recon.txt` (owner, 2026-12-14)
- [x] C1 audit (owner, 2026-12-14; `backup.md` → C1: only an 18-month-old backup, 1381 WAL segments 1.0 GB, verify ok, retention never ran) — original item: `pgbackrest info` / version / log, what `archive-push` does (compression, checksum, no overwrite, sync vs async), archive size vs WAL written (the `archive_timeout` padding); drill (later, approval): broken archiving → WAL piles up in `pg_wal`
- [x] C2 (owner, 2026-12-14; `backup.md` → C2: pgBackRest full 12.1 s 976 → 194 MB; pg_basebackup 13.7 s; PG 17 can't verify tar → use `-Fp`; guide `docs/backup-restore.md`) — original item: native `pg_basebackup` (tar, manifest, fast checkpoint) + `pg_verifybackup`, and `pgbackrest backup`; size and duration of both
- [x] C3 (owner, 2026-12-14; `backup.md` → C3): (a) pgBackRest PASS, RTO 3.2 s; (b) native PASS, RTO 2.2 s; finding: the replayed lock of the stop transaction blocks reads of that table while paused — original item: PITR drill on :5440, database `pitr_drill` (not `nebula`): note T, "accidental" `DROP TABLE`; (a) native: base backup + `recovery.signal` + `restore_command = pgbackrest archive-get` + `recovery_target_time = T`; (b) `pgbackrest restore --type=time`; table back in both; RTO and real RPO
- [x] C4 (owner, 2026-12-14; `backup.md` → C4): PASS — native incremental 0.8 s / 58 MB vs pgBackRest file-level incr 6.8 s / 198 MB → 62.5 MB; combine 2.3 s; `summarize_wal` now on. Open: pgBackRest block incremental (`repo1-block`) — original item: incremental: PG 17 (`summarize_wal=on`, `pg_basebackup --incremental`, `pg_combinebackup`) vs pgBackRest diff/incr
- [x] C5 (2026-12-14; `backup.md` → C5): 4 archiving alerts, 13 promtool cases; drill: `PgWalArchivingFailing` pending +4.5 min, firing +6.6 min after the break, backlog drained in 23 s after the fix; defect fixed (`PgWalArchiveStale` duplicated Failing). Open: `pg_wal` growth / `PgWalDirectoryLarge` and `PgWalArchiveStale` never seen live; retention check after the next full
- [x] Retention check (owner, 2026-12-14; `backup.md` → Retention): third full → June 2025 set + old WAL expired in 0.48 s, archive 1.2 GB → 124 MB; PITR window now from 2026-12-14 18:16. Open: no backup schedule
- [ ] C6 (optional) offsite repo (MinIO as pgBackRest `repo2`, S3 type) + restore from it

Production mapping (→ `docs/progress/cloud.md` at the end): RDS automated backups + PITR do C1–C3; RPO/RTO, retention and restore tests are still ours to define and prove.

#### Open at closure
- **No backup schedule:** fulls/incrs only by hand; the PITR window is "2 fulls back" and replay time grows with WAL since the last backup — a launchd job (+ an alert on the age of the newest backup) is the missing piece.
- **C6 offsite** not done: repo, archive and data on one disk (`LAB:`); pgBackRest `repo2` on MinIO (P11) is the candidate. `cipher: none`.
- Full loss of the primary (`docs/backup-restore.md` §6: restore in place, re-clone the replicas, app cache) never drilled.
- Alerts never seen live: `PgWalArchiveStale` (blind without a connected standby), `PgWalDirectoryLarge`, `PgArchiverMetricsMissing`; detection delay of `PgWalArchivingFailing` is ~6.6 min by design.
- pgBackRest block incremental (`repo1-block` + `repo1-bundle`) not tried; the 58 MB of the native incremental not split into blocks vs streamed WAL.
- No `archive-push` log file in the pgBackRest log directory (cause unknown); `data_checksums = off`; foreign `repmgr/` tree (225 files) inside the data directory is copied into every backup.
- Native backups under `~/pg-backup/` (C2–C4, several GB) are the owner's to remove.

### Selected open items round (2026-12-12 → 2026-12-14; owner order: P12 → P13 → selected open items → live drills at the end; moved from `current-phase.md` 2026-12-14, session 44)

Done 2026-12-14 (session 41): **`x-canary` restriction** (option A: api key + 10 req/s per match) — applied and verified in kind by the owner (`docs/progress/kubernetes.md` → "`x-canary` restriction"; open there: canary log-header check, route tests).
Done 2026-12-14 (session 42): **trivy gate first run** red → cross-spawn bumped, 4 nginx CVEs accepted until 2026-12-28 → green on PR #24 (`docs/progress/cloud.md` §7).
Done 2026-12-14 (session 43): **board rank rollout** finished (below); **CI `integration` job** (PG/Redis/RabbitMQ service containers, all `*.int.test.ts`; PR #28 green per owner); **`movies-web` on the official nginx 1.30.9** — `.trivyignore` emptied (`cloud.md` §7).

#### Live board (owner request 2026-12-14: "B"; plan approved: D1 viewer+, D2 `rank` in board items, D3 keep the 1 s outbox poll; closed with open items 2026-12-14)

Other users' changes appear on an open board. Mechanism, decisions, failure modes: `docs/progress/ui.md` → "Live board". Branch `board-live` (B1–B5 `3783e3f`…`819c3f0`, then B6/B7/fixes; pushed up to `7c80d2c` by the owner, CI green; not merged — later commits of session 44 not pushed).

- [x] B1 producer: outbox handler → Redis Stream `movies:board:events` (`3783e3f`)
- [x] B2 `GET /v1/board-events` SSE, per-process fan-out hub, catch-up / `reset` (`4f0c8ea`)
- [x] B3 `rank` in board items, cache prefix `movies:v3:board:` (`88942c5`)
- [x] B4 Envoy rule `events` matches `/v1/board-events` (`fa8052b`)
- [x] B5 UI: live events by version, queue during save/load, indicator (`7498ae7`)
- [x] Owner (2026-12-14): int tests `cache-invalidation`, `board-events`, `movies-board` + `route-protection` green after two gap-detection fixes (`7c80d2c`: XINFO reply is an object; `max-deleted-entry-id` ignores MAXLEN trims → new gap rule; reset reason `catchup_failed`); pushed, CI green. PR to `master` not opened yet
- [ ] Owner: kind — new API tag (`deploy/k8s/shared/kustomization.yaml`, now `board-rank.1`), rebuild `movies-web` + `rollout restart`, `kubectl apply -k deploy/k8s/gateway`; two browsers: move in one, see it in the other (~1 s)
- [x] B6 (assistant, 2026-12-14, `e9691fb`): `observability/prometheus/rules/board.rules.yml` — `BoardEventLagHigh` (p95 > 5 s, ≥ 5 events/5m, for 10m), `BoardStreamResets` (> 10 % of stream ends, > 3/5m, for 10m; a Redis-restart burst doesn't fire); promtool tests `tests/board.rules.test.yml` (8 cases, mutation-checked); inhibition `RedisDown`/`OutboxBacklogTooOld`/`PostgresDown` → board alerts (`alertmanager.yml`); Grafana row "Live board (B6)" in `movies-api.json`; runbooks in `observability.md`. Owner: `up -d --force-recreate alertmanager` (single-file bind mount), Prometheus `curl -X POST localhost:9090/-/reload` (rules dir is a directory mount), check that the row renders in Grafana
- [ ] B7 (owner drills; fan-out done 2026-12-14 → `docs/progress/ui.md` → "B7 fan-out drill": run 1 lost 21/60 writes to old-build kind API/canary consumers → rule `docs/practices.md` §2.1; run 2 host only: 11 940/11 940 delivered, p95 923 ms, resume OK. drill marks for disruptions `f8dac29` (Enter / SIGUSR2). Open: Redis restart and API restart with open streams — the two labelled runs had no disruption (no mark, no resets/errors), 500 streams on kind with the new image): fan-out script `scripts/board-fanout-drill.ts` 200–500 SSE connections (PATCH → delivery p95; hypothesis ≤ 1.5 s, dominated by the 1 s poll), Redis restart (all streams `reset` → reload), API rollout with open streams

#### Board rank rollout (owner request 2026-12-14; done 2026-12-14 — PRs #24, #26 PATCH fix, #27 contract, #28 kind tag)

Board view with Jira-like columns per status and manual card order. Design and decisions: `docs/progress/postgres.md` → "Board rank"; UI: `docs/progress/ui.md` → "Board view"; rollout order + owner commands: `docs/practices.md` §3 (single home of the steps' state).

- [x] 1 Expand migration `1797232821405` (nullable `rank numeric`, `movies_rank_finite` NOT VALID)
- [x] 2 Dual write (INSERT / status change → top of the column)
- [x] 3 Backfill script `scripts/backfill-movie-rank.ts` (no version bump — owner)
- [x] 4 Index migration `1797233377065` (CONCURRENTLY `(status, rank, id)`)
- [x] Owner: integration tests (`movies-board`, `movies`, `rank-backfill`) + route tests `movies.test.ts` — passed 2026-12-14 after fixing a 500 on every PATCH (`42P08`, `$2` varchar vs text; PR #26)
- [x] Owner: app DB — P5.4b, rank column, backfill (1 000 009 rows ranked, 0 NULL), index (`indisvalid = true`) — 2026-12-14. Open: HOT/dead tuples after the backfill (`n_tup_upd`, `n_tup_hot_upd`, `n_dead_tup`), `EXPLAIN` of a column page (query in `docs/practices.md` §3 — the first attempt sorted the unaliased `rank::text` column)
- [x] 5 Contract: migrations `1797237973392` (5a) / `1797237973393` (5b), backfill script/module + transitional tests deleted (2026-12-14). Owner: int tests passed (after `TRUNCATE` of `movies_test`: leftover NULL-rank rows failed 5b's VALIDATE with 23514 — rolled back cleanly); app DB `\d movies` → `rank numeric NOT NULL DEFAULT (- EXTRACT(epoch FROM clock_timestamp()))`, `movies_rank_finite` validated
- [x] 6 API: board read + `position` move
- [x] 7 UI board (`?view=board`)
- [x] Owner: kind image bump (`movies:board-rank.1` + `movies-web` rebuilt, 2026-12-14; migrate Job completed, API/web pods ready) and board working in the browser via `https://127.0.0.1:8443` (owner, 2026-12-14). Not reported: "Move…" keyboard path, 409 reload with two tabs, CSP console with the CDK drag preview

#### Open side tasks from 2026-12-13 (details in the linked homes)

- **kind image `board-rank.1`** (deployed by the owner 2026-12-14) carries all code up to PR #27 — incl. the Ollama bound, P5.4b and the PATCH fix below; the migrate Job ran (nothing pending: the app DB was migrated by hand).
- **Reviews on local Ollama** (`de1e256`) → `docs/progress/messaging.md`. (The kind worker runs it since image `live-review.1`.)
- **Ollama concurrency bound** (2026-12-13, owner-approved): review prefetch 1 for `ollama` (`docs/progress/messaging.md` → "Review prefetch per generator"), ingestion embeds ≤ 2 per document (`docs/progress/rag.md` → Ollama contention). Verified (owner, 2026-12-13): `k6:contention` contention p95 911 → 106 ms (100% overlap), ingestion 0 failures, 2.24 s/document. In kind since `board-rank.1`; worker log `reviewPrefetch: 1` not reported.
- **Ask answer streaming** `POST /v1/agent/ask/stream` (`933bc30`) → `docs/progress/agent.md` → "Ask streaming". Route tests (`agent.test.ts`, `route-protection.test.ts`) passed (owner, 2026-12-13); the Envoy rule was applied with the gateway kustomization under `k6:rollout` (0 failed, 2026-12-13). Open: buffering through Envoy not checked.
- **Live review text** (approved 2026-12-13: option A Redis Streams, viewer+, `GET /v1/review-events/:id`) → `docs/progress/messaging.md` → "Live review text". Step 1 (`ddd544f`) and step 2 (`cd5cec0`) done; route + integration tests passed (owner); stream verified in kind through Envoy (owner; API tag `live-review.1` — the first `deploy.sh` changed nothing because `newTag` was still `p13.8`); gateway apply under `k6:rollout`: 0 failed of 18001. **Not reported:** UI draft in the browser; kind worker logs free of Redis errors.
- **P10.7 f — UI idempotency key** (`81a7236`) → `docs/progress/ui.md` → Edit. **Not verified:** in the browser (PG stopped → Save → Retry → exactly one new version); kind `movies-web` rebuilt 2026-12-14 (board deploy), so the code is there.
- **P5.4b reconciliation of stuck review jobs** (2026-12-13, owner-approved, migration `1797171495622`) → `docs/progress/messaging.md` → P5.4b; alert `ReviewJobsReconciled`. Migration applied on the app DB (owner, 2026-12-14, before the rank column); int tests now run in CI `integration` (PR #28 green per owner). **Not verified:** a reconciliation seen live (`review_reconciliation_total`).
- **`/v1/metrics` blocked at the edge** (`d510401`, rule `metrics-deny`) → `docs/progress/auth.md` → Open items. Verified live (owner): 404 + `ROUTE_NOT_FOUND`, also with `x-canary`. Not reported: agent targets still up.
- **Alerts `ReviewJobsReconciled`, `EnvoyMetricsMissing`** → `docs/progress/observability.md` (runbooks). promtool-tested; Prometheus not recreated, never seen firing live.
- **Documents topology int test** (`6d9db8c`, `src/messaging/document-topology.int.test.ts`) — runs in CI `integration` since PR #28 (green per owner).

Done the same day (no open items here): UI Ask screen `/ask` (`102484c`), agent thinking switch (`3fe3e4f`), run guide `docs/running.md` (`e26adda`); `trust proxy` recorded as not applicable in kind (`auth.md` → Open items).
