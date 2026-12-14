# Observability — progress and runbooks

_Started: 2026-11-17 · Roadmap phase P1 · Code and config are the source of truth._

## What runs where

| Component | Where | URL |
|---|---|---|
| Movies API (`npm run dev`) | host | `http://localhost:3000/v1/metrics` |
| Worker (`npm run worker`, P5.5) | host | `http://localhost:3002/metrics` |
| RabbitMQ (Homebrew) | host | `http://localhost:15692/metrics` (aggregated), `/metrics/detailed?vhost=/&family=…` (per queue) |
| PostgreSQL, Redis | host | — |
| Prometheus | compose | http://localhost:9090 |
| Alertmanager | compose (no external receivers) | http://localhost:9093 |
| Grafana (dashboard "Movies API") | compose | http://localhost:3001 |
| postgres_exporter, redis_exporter | compose, internal network only | scraped by Prometheus |

All ports bind to `127.0.0.1`. Containers reach the host via `host.docker.internal`.

## Start / stop

```bash
cp observability/env.example observability/.env        # once; fill in passwords (no empty values)

npm run obs:up      # docker compose ... up -d
npm run obs:down    # docker compose ... down (keeps data volumes)

# Both scripts pass --env-file: depending on the Compose version, the implicit .env is read
# from the current directory, which from the repo root is the APP's .env.
# For other compose commands use the same flags, e.g. via an alias:
alias obs='docker compose -f observability/compose.yml --env-file observability/.env'

obs ps
obs logs -f postgres-exporter redis-exporter
```

Check required variables are set without printing them:
`grep -cE '^(GRAFANA_ADMIN_PASSWORD|PG_EXPORTER_PASSWORD|PG_EXPORTER_DATABASE)=.' observability/.env` → `3`.

PostgreSQL monitoring role (once, least privilege):

```sql
CREATE ROLE movies_monitor LOGIN PASSWORD '...';
GRANT pg_monitor TO movies_monitor;
```

After editing rules: `curl -X POST http://localhost:9090/-/reload`.

## Verification

```bash
# Config and rule syntax
docker run --rm -v "$PWD/observability/prometheus:/p:ro" --entrypoint promtool \
  prom/prometheus:v3.4.0 check config /p/prometheus.yml
docker run --rm -v "$PWD/observability/prometheus:/p:ro" --entrypoint promtool \
  prom/prometheus:v3.4.0 check rules /p/rules/movies.rules.yml /p/rules/slo.rules.yml /p/rules/rag.rules.yml

# Rule unit tests (synthetic series, no running stack needed)
docker run --rm -v "$PWD/observability/prometheus:/p:ro" --entrypoint promtool \
  prom/prometheus:v3.4.0 test rules /p/tests/movies.rules.test.yml /p/tests/slo.rules.test.yml /p/tests/rag.rules.test.yml /p/tests/rag-slo.rules.test.yml

# Or with a local promtool (Homebrew), from observability/prometheus:
#   promtool check rules rules/*.rules.yml && promtool test rules tests/*.test.yml

# Alertmanager config
docker run --rm -v "$PWD/observability/alertmanager:/a:ro" --entrypoint amtool \
  prom/alertmanager:v0.28.1 check-config /a/alertmanager.yml
```

`check config` reports the `/etc/prometheus/rules/*.rules.yml` glob relative to the container layout; if it complains about rule files, run `check rules` separately (above).

Live checks: Prometheus → Status → Targets: all `UP`. Then the drills below.

### Alert drills (prove each alert fires and resolves)

| Drill | Expected |
|---|---|
| Stop the app (Ctrl+C on `npm run dev`) | `MoviesApiDown` pending → firing after ~1m; resolves after restart |
| Stop Redis (`brew services stop redis`), call `GET /v1/movies` a few times per minute | `RedisDown` (warning), `CacheErrors` (warning); `/readyz` stays 200 with `redis: "down"` |
| Stop PostgreSQL | `PostgresDown` (critical); `/readyz` → 503 |
| Stop Redis, then `PATCH` a movie | outbox retries → `OutboxBacklogTooOld` after the oldest event passes 120s |

Record outcomes (time to fire, time to resolve, surprises) at the bottom of this file.

## Known limitations

- Single Prometheus, local volume, 7d retention; no remote storage, no HA.
- Alertmanager has a `null` receiver for every alert except `Watchdog` (webhook to the local `scripts/deadman.ts`, P1.3): alerts are visible in its UI, nothing is sent out. Inhibit rules since P1.1.
- `/v1/metrics` is unauthenticated and on the same port as the API.
- Thresholds (5% errors, 500 ms p99, 120 s outbox age) are guesses until P2 load tests.
- Node.js default metrics carry a double prefix (`nodejs_nodejs_*`) because the app registers them with `prefix: "nodejs_"`. Renaming would change metric names; left as is.
- Outbox counters are per process and reset on restart; alerts use `increase()`/`rate()`.
- SLOs are defined over 30d, but retention is 7d: burn-rate alerts work (longest window 3d),
  "remaining 30d budget" cannot be computed. The slow-burn alert needs 3d of data after a
  fresh Prometheus volume to be meaningful.
- SLO targets (99.5% availability, 99% ≤ 250 ms) and traffic guards (0.1 / 0.01 req/s) are
  guesses until P2. `HighErrorRatio`/`HighLatencyP99` overlap with the SLO alerts; kept for
  comparison, decide after drills.

## Label cardinality review (2026-11-17)

Goal: no IDs, raw URLs or unbounded user input as label values.

| Metric(s) | Labels | Values | Bounded |
|---|---|---|---|
| all app metrics | `service` | constant `movies-api` | yes |
| `cache_requests_total` | `cache`, `result` | code enums (`hit/miss/error`) | yes |
| `outbox_events_total` | `result` | code enum | yes |
| `pg_pool_connections` | `pool`, `state` | `write/read` × `total/idle/waiting` | yes |
| `http_requests_total`, `http_request_duration_seconds` | `method`, `route`, `status_code` | route **template** (`/v1/movies/:id`), else `unmatched` | yes, see below |
| `redis_exporter` | per-db, per-command | no `check-keys` configured → no per-key series | yes |
| `postgres_exporter` | `datname`, `state`, … | `application_name` is client-set (today only `movies-*`) | yes in practice; to confirm live |

Findings:
- **Fixed:** `route` used `req.baseUrl` as sent by the client. Express routing is
  case-insensitive, so `GET /V1/movies` was served but labelled `route="/V1/movies"` —
  invisible to the SLO rules, `HighLatencyP99` and dashboard panels that filter on
  `route="/v1/movies"`. Reproduced with the project's Express 5.3.0 (no network);
  fix: `req.baseUrl.toLowerCase()` (all mount paths are lower-case, no params).
  Regression tests in `src/routes/movies.test.ts` ("HTTP metrics route label"), passed (owner).
- **Accepted:** `route="unmatched"` keeps any HTTP method the Node parser accepts (fixed list
  of a few dozen) × 404/400/413 → worst case estimated at ~1–2k histogram series (estimate,
  not measured). Collapse `method` to `other` for unmatched routes if it ever matters.
- Double slashes (`/v1//movies`) and unknown sub-paths (`/v1/movies/123` for GET) → `unmatched`.

Live check (owner, 2026-11-17, app restarted with the fix):
- **Total: 2437 head series** (prometheus 848, postgres 858, redis 511, movies-api 139 live /
  188 in head incl. series of the previous process). Nothing near a cardinality problem.
- Largest metrics are Prometheus' own and exporter histograms (≤ 105 series each);
  app `http_request_duration_seconds_bucket` = 22 live (2 route/method combos × 11 buckets).
- `count by (route, method) (http_requests_total)`: only `GET /v1/movies` and `GET /readyz`
  (no PATCH since restart); no IDs, no `/V1`.
- **Finding (accepted, not fixed):** `pg_stat_activity_count` / `pg_stat_activity_max_tx_duration`
  carry the client-set `application_name`. pgAdmin sets values with IDs
  (`pgAdmin 4 - CONN:1348384`), so each new pgAdmin connection creates new series (churn),
  and these labels also list every database in the cluster, not only the app's.
  Locally negligible (34 series). Production fix belongs at the source: a policy that
  `application_name` is a fixed service name (the app uses fixed `<SERVICE_NAME>:<pool>` values: `movies-api:write|read|health-write|health-read`, `movies-worker:…`; was `movies-api:primary` for every pool and process until P3.5).
  Relabelling it away in Prometheus would collide series (duplicate samples), so it is not
  done here. Whether a postgres_exporter flag can drop the label is unchecked.

Queries used:
```promql
topk(15, count by (__name__) ({__name__=~".+"}))
count by (job) ({__name__=~".+"})
count by (route, method) (http_requests_total)
group by (application_name, usename) (pg_stat_activity_count)
```
plus Status → TSDB Status ("Top 10 label names with high value count").

## SLOs and burn-rate alerts

Rules: `observability/prometheus/rules/slo.rules.yml` (table of SLOs, windows and burn rates
in the header). Both SLOs cover `GET /v1/movies` only.

| SLO | Good event | Target (30d) | Error budget |
|---|---|---|---|
| `movies_list_availability` | response is not 5xx (4xx count as good) | 99.5% | 0.5% |
| `movies_list_latency` | request ≤ 250 ms (`le="0.25"` bucket) | 99% | 1% |

- **Burn rate** = observed error ratio / error budget. 1× spends exactly the 30d budget in
  30d; 14.4× spends 2% of it in 1h.
- **Two windows per alert:** the long window proves the burn is significant, the short one
  makes the alert resolve soon after the burn stops. `Fast` (critical) = 14.4× over 1h+5m
  **or** 6× over 6h+30m; `Slow` (warning) = 1× over 3d+6h.
- **Why 250 ms:** a ratio "requests under X" is exact only when X is a histogram bucket
  boundary (buckets: …, 0.1, 0.25, 0.5, …). Changing the threshold means changing buckets.
- **Traffic guards:** without them one failed request out of two is a 50% error ratio ≈ 100×
  burn. Below the guard the SLO alerts are silent; `MoviesApiDown` still covers a dead app.
- Recording rules `slo:movies_list_{availability,latency}_errors:ratio_rate{5m,30m,1h,6h,3d}`
  and `slo:movies_list_requests:rate{1h,6h,3d}` can be graphed directly in Prometheus.
- **Known gap (found 2026-12-02 in P7.6, not fixed):** the movies-list availability ratio is
  `1 - good/total`, which is *empty* when no non-5xx series exists in the window (e.g. a fresh
  process that fails every request) → the SLO alerts stay silent in a total outage
  (`HighErrorRatio` and `MoviesApiDown` still fire). The RAG answer SLO uses
  `(5xx or vector(0)) / total` instead; switching the movies list is a separate change.

### POST /v1/rag/answer (P7.6)

| SLO | Good event | Target (30d) | Error budget |
|---|---|---|---|
| `rag_answer_availability` | response is not 5xx (429/4xx good; limiter 503, upstream 503/502, deadline 504 are errors) | 99% | 1% |
| `rag_answer_latency` | non-429 request ≤ 5 s (`le="5"`, the largest bucket; 429s excluded — answered before any work) | 95% | 5% |

- Same windows and burn rates as above; alerts `RagAnswer{Availability,Latency}BudgetBurn{Fast,Slow}`.
- Traffic guards lower than the movies list (answers are rate limited and rare): 0.02 req/s for
  1h/6h, 0.002 req/s for 3d. `rate()` divides by the whole window, so a fresh series needs
  > 72 requests in the last hour before a fast alert can fire — drills need sustained load.
- 5 s is a placeholder until a real LLM is measured (owner D3: no bucket change now).
- Tests: `observability/prometheus/tests/rag-slo.rules.test.yml` (incl. a total outage with
  no successful answer ever counted, and fast 429s that must not hide slow answers).
- Dashboard (2026-12-03): row "RAG answer & rate limiting (P7)" in `movies-api.json` — answer
  status/s, SLO burn rate (5m/1h, lines 6 and 14.4), stage latency, generations + skipped,
  attempts, rate-limit decisions; `job="movies-api"` only (review generation is the worker's).
- Drills: `npm run k6:rag -- -e MODE=…` (`docs/perf/baseline.md` → P7.6, expected alerts per
  mode). **Not run** (deferred by the owner, 2026-12-03) — no RAG alert seen firing yet.
  Derived from the rules/code, to confirm in a drill: a deadline (504) ends generation as
  `cancelled`, so `RagGenerationFailing` stays silent and only the SLO sees it; client
  disconnects (499) never reach `http_requests_total` (recorded on `finish`, `rag.md` known
  issue #13), so the SLO doesn't see them either.

---

## Runbooks

Each: what it means → first checks → likely causes.

### MoviesApiDown

Prometheus cannot scrape `host.docker.internal:3000/v1/metrics`.
1. Is the app running? `curl -i localhost:3000/healthz`.
2. Prometheus → Status → Targets: error text (connection refused vs timeout vs 404).
3. If the app is up but the target is down: Docker → host networking (`host.docker.internal`), port changed (`PORT`).

### MoviesListAvailabilityBudgetBurn

`…Fast` (critical) / `…Slow` (warning): 5xx on `GET /v1/movies` are spending the 0.5% error
budget too fast. Fast = page now; Slow = a ticket, the budget will run out before 30d.
1. Prometheus: `slo:movies_list_availability_errors:ratio_rate5m` vs `…_rate1h` — still
   burning or already over (Fast stays firing up to 30m after recovery via the 6h/30m pair)?
2. Same checks as [HighErrorRatio](#higherrorratio): logs by `status_code >= 500`, `/readyz`.
3. Slow only: look for a steady low error rate (e.g. timeouts on a slow query) rather than an
   outage; compare `ratio_rate3d` with `ratio_rate6h`.

### MoviesListLatencyBudgetBurn

`…Fast` / `…Slow`: more than 1% of `GET /v1/movies` requests take over 250 ms.
1. Dashboard "GET /v1/movies latency" + "Cache hit ratio": a cache outage adds a PostgreSQL
   round trip and up to the 1 s Redis command timeout per request.
2. `pg_pool_connections{state="waiting"}`, event loop lag, PostgreSQL server connections.
3. Same checks as [HighLatencyP99](#highlatencyp99).

### RagAnswerBudgetBurn

`RagAnswer{Availability,Latency}BudgetBurn{Fast,Slow}`: `POST /v1/rag/answer` fails (5xx) or is slower than 5 s too often for its SLO (section "SLOs and burn-rate alerts" → P7.6).
1. Which status? `sum by (status_code) (rate(http_requests_total{route="/v1/rag/answer"}[5m]))`: 503 → upstream (`RagGenerationFailing`) or limiter (`RateLimiterUnavailable`); 504 → deadline (30 s); 502 → non-retryable upstream errors.
2. Slow: `histogram_quantile(0.95, sum by (le, stage) (rate(rag_stage_duration_seconds_bucket{operation="answer"}[5m])))` — embed (Ollama cold load, up to its 10 s timeout), search, or generate (retries add 1 s + 2 s backoff).
3. Fault exercise (`RAG_ANSWER_GENERATOR=fault`) running? Then expected.

### HighErrorRatio

More than 5% of requests return 5xx for 5 minutes (with > 0.1 req/s).
1. Dashboard "Requests / s by route" + "5xx error ratio": which route?
2. App logs: `level >= 50` (error) around the start time; `requestId` from a failing response's `x-request-id`.
3. Check `PostgresDown`, `PgPoolWaiting` — most 5xx here come from PostgreSQL (statement timeout 2s, pool exhaustion).

### HighLatencyP99

p99 of `GET /v1/movies` above 500 ms for 10 minutes.
1. Cache hit ratio dropped? (version bump → all list keys cold; Redis down → every request pays up to the 1s Redis command timeout before falling back).
2. `PgPoolWaiting`, server connections, slow queries (`pg_stat_activity`, `EXPLAIN (ANALYZE, BUFFERS)`).
3. Event loop lag panel: CPU-bound work in the process.

### CacheErrors

Redis lookups fail; responses are served from PostgreSQL (degraded, not down).
1. `RedisDown` firing? `redis-cli ping`.
2. App logs: `component=redis` errors (reconnect loop).
3. Expect higher latency and PostgreSQL load until Redis is back.

### PgPoolWaiting

Requests wait for a pool connection (`pg_pool_connections{state="waiting"} > 0`).
1. Which pool (`write`/`read`)? Total = `PG_POOL_MAX`? Since P3.5 `/readyz` no longer fails on pool saturation (dedicated probe connections) — this alert is the signal.
2. Long-running queries holding connections: `SELECT pid, application_name, state, wait_event_type, wait_event, now()-query_start, query FROM pg_stat_activity WHERE application_name LIKE 'movies-%'` (`application_name` = `<service>:<pool>`); lock waits: `pg_blocking_pids(pid)` (P3.5 drill: one row lock held in another session starves the write pool; `lock_timeout` 500 ms bounds each wait).
3. Load spike vs leak (connections not released). Pool size changes need P2 numbers; see the PgBouncer note in roadmap P3.

### OutboxBacklogTooOld

Oldest pending cache-invalidation event is older than 2 minutes → list cache may be stale.
1. Is the worker running (it runs inside the API process)? `MoviesApiDown`?
2. Outbox panel: `retry_scheduled` rising → handler failing (usually Redis). `RedisDown`?
3. SQL: `SELECT id, event_type, attempts, available_at, locked_by, locked_until, last_error FROM cache_invalidation_outbox WHERE processed_at IS NULL AND dead_lettered_at IS NULL ORDER BY id LIMIT 20;`

### OutboxBacklogStale

Backlog gauges have not been refreshed for over a minute, so `OutboxBacklogTooOld` is blind.
1. App logs: `Outbox backlog metrics refresh failed`.
2. PostgreSQL reachable? Worker loop alive (process up but loop stuck)?

### OutboxDeadLetters

An event reached 20 attempts and will not be retried; that invalidation is lost.
1. `SELECT id, event_type, attempts, last_error, dead_lettered_at FROM cache_invalidation_outbox WHERE dead_lettered_at IS NOT NULL ORDER BY dead_lettered_at DESC LIMIT 20;`
2. Fix the cause (`last_error`), then decide: re-queue (`UPDATE … SET dead_lettered_at = NULL, attempts = 0, available_at = now()` — safe because the handler is idempotent) or bump the list version manually.

### PostgresDown

`postgres_exporter` cannot connect (`pg_up == 0`).
1. Is PostgreSQL running? `pg_isready`.
2. If PostgreSQL is fine (`/readyz` shows `postgres_*=up`): it's the exporter. Read
   `obs logs --tail=30 postgres-exporter`: `database "…" does not exist` → wrong
   `PG_EXPORTER_DATABASE`; `password authentication failed` → password/role;
   `no pg_hba.conf entry` → allow the Docker host address. After editing
   `observability/.env`, recreate: `obs up -d postgres-exporter`.
3. App impact: `/readyz` → 503, writes fail.

### RedisDown

`redis_exporter` cannot connect (`redis_up == 0`). Warning only: cache with PostgreSQL fallback.
1. `redis-cli ping`.
2. If Redis is fine: Redis bound only to `127.0.0.1` / protected mode may reject connections from Docker; exporter credentials.
3. Watch `HighLatencyP99` and PostgreSQL load meanwhile.

### ExporterDown

Prometheus cannot scrape an exporter container; `pg_up`/`redis_up` disappear instead of turning 0.
1. `obs ps` and `obs logs <service>` (alias from "Start / stop").

### RedisRejectingWritesOOM

Redis answered `OOM` (at `maxmemory` with `noeviction`, `observability/prometheus/rules/redis.rules.yml`, P4.4). `noeviction` is deliberate: any evicting policy silently resets the rate limiter (`docs/progress/redis.md` → P4.4). Effects: `rag/answer`, review POST, `agent/ask` → 503 `RATE_LIMIT_UNAVAILABLE` (`RateLimiterUnavailable` fires too); list pages are not cached any more → uncached pages hit the PostgreSQL primary on every read (`Movies cache write failed` in API logs; `cache_requests_total` does not show it).
1. `redis-cli INFO memory` (`used_memory_human`, `maxmemory_human`) and `redis-cli --bigkeys` / the census of `scripts/p4-redis-recon.sh`: what fills memory — list pages of many versions (write bursts), limiter buckets (many client IPs), foreign keys?
2. Relief: raise `maxmemory` (`CONFIG SET`, then persist in `redis.conf`), or delete orphaned list pages of old versions (`SCAN` `movies:v2:list:v<old>:*` + `UNLINK`; they expire within 75 s anyway). Never switch to an evicting policy as a fix — it turns 503s into an unlimited billable endpoint.
3. Local Redis has `maxmemory 0` — this fires only if someone set a limit (e.g. a killed P4.4 drill: `CONFIG GET maxmemory`).

### PostgresReplicaReplayStalled

A standby's replay position has not moved for 2 min while it is behind (`pg_stat_replication_pg_wal_lsn_diff > 0`). Rules: `observability/prometheus/rules/postgres-replication.rules.yml` (P3.6f; why bytes, not time: `docs/progress/postgres.md` → P3.6b/c).
1. Which standby: the `slot_name` label of `pg_stat_replication_*` is a number, not the slot (most likely the walsender pid) — on the primary `SELECT pid, client_port, state, replay_lsn FROM pg_stat_replication;`. Local: R1 :5433, R2 :5434.
2. On the standby: `SELECT pg_get_wal_replay_pause_state();` — `paused` → someone ran `pg_wal_replay_pause()` (the P3.6 drill does; its trap resumes): `SELECT pg_wal_replay_resume();`. Otherwise the startup process is blocked or failing: standby server log, `pg_stat_activity` on the standby for long queries (replay waits up to `max_standby_streaming_delay` = 30 s on conflicts, then cancels them).
3. App impact: reads that go to this standby are stale — since P3.6e only when Redis is down, plus the agent's `listMovieSummaries`. To take it out of the read path: unset `PG_REPLICA_*` and restart the API. Primary WAL is **not** retained by a replay stall (slot follows flush, P3.6b).

### PostgresReplicaLagHigh

A standby replays but stays > 64 MiB behind for 5 min (threshold is a guess). Usually write burst vs standby I/O, or a standby busy with long queries. Same diagnostics as above; watch whether `pg_stat_replication_pg_wal_lsn_diff` is shrinking.

### PostgresReplicationSlotInactive

No walsender on a slot for 5 min: the standby is down or cannot connect. The slot keeps its `restart_lsn`, so the primary retains WAL (local `max_slot_wal_keep_size = -1`: unlimited).
1. Is the standby running? `pg_isready -p 5433` / `-p 5434`; its log (`primary_conninfo`, auth).
2. Gone for good: `SELECT pg_drop_replication_slot('<slot>');` on the primary (the standby must then be re-cloned). Don't drop a slot of a standby that is coming back.

### PostgresReplicationSlotRetainingWal

A slot holds > 1 GiB of WAL on the primary (`pg_replication_slots_pg_wal_lsn_diff`). Disk risk for the primary. Usually follows `PostgresReplicationSlotInactive`. Check free space of the primary's data directory; restore the standby or drop the slot (above). Production: set `max_slot_wal_keep_size` so the slot is invalidated instead of filling the disk.

### PostgresReplicationMetricsMissing

`pg_replication_slots_active` absent for 10 min while the exporter and PostgreSQL are up: slots were dropped, or an exporter upgrade renamed/removed the legacy server queries the replication alerts use (`pg_stat_replication_*`, `pg_replication_slots_*`). Query `{job="postgres", __name__=~"pg_replication.*|pg_stat_replication.*"}` and update the rules.

### WorkerDown

`up{job="movies-worker"} == 0`: the worker process is gone (its metrics server starts first and closes last). Broker messages are not relayed and review jobs are not processed; the API keeps accepting reviews (rows pile up in `message_outbox`).
1. Is `npm run worker` running? Its last log lines: `Worker failed to start` (exit 1: PG, broker after ~15 s, or `EADDRINUSE` on `WORKER_METRICS_PORT`).
2. Started without `npm run worker`? Then `SERVICE_NAME` is not `movies-worker` (startup warning) — the target is still scraped, only labels differ.
3. After restart: `MessageOutboxBacklogTooOld` resolves as the relay catches up.

### RabbitMqDown

Prometheus cannot scrape the broker (`rabbitmq` or `rabbitmq-detailed` job). `ReviewConsumersMissing` stays silent meanwhile (by design).
1. `brew services list | grep rabbitmq`; `rabbitmq-diagnostics ping`.
2. Broker up but scrape fails: `rabbitmq-plugins list | grep prometheus` (plugin must be enabled), `curl -s localhost:15692/metrics | head -3`.
3. Impact: relay retries with backoff (outbox keeps the messages); consumer reconnects via amqplib recovery.

### ReviewConsumersMissing

`reviews.generate` has no consumer (or the queue is gone) while the broker is scraped. Review jobs stay `queued`.
1. `WorkerDown`? Then fix that first.
2. Worker up: logs `Review consumer failed to start; retrying` every 5 s → usually `PRECONDITION_FAILED` (406): a queue was declared with other arguments. Changing arguments needs the queue deleted first (`docs/progress/messaging.md` → P5.4, `topology.ts` header) — check for messages before deleting.
3. Queue gone (deleted by hand): the consumer's reopen re-declares it; if the alert persists, restart the worker.

### ReviewDeadLetterQueueNotEmpty

`reviews.generate.dlq` holds messages. Nothing consumes it: the alert stays until an operator acts.
1. Inspect (management UI → Queues → `reviews.generate.dlq` → Get messages, ack mode "Nack message requeue true"): `x-death[0].reason` = `rejected` (handler: invalid message, permanent error, attempts exhausted) or `delivery_limit` (repeated crashes before ack).
2. Per `jobId`: `SELECT id, status, attempts, last_error FROM review_jobs WHERE id = '<jobId>';` — `failed`/`succeeded`/`superseded` = nothing to do; `queued`/`running` = stuck (review finding 1) → manual recovery SQL in `docs/progress/messaging.md` → P5.4 → Failure modes.
3. Purge the DLQ once every message is accounted for (`rabbitmqctl purge_queue reviews.generate.dlq`).

### ReviewJobsReconciled

The worker's reconciliation (P5.4b, `src/workers/review-reconciliation.ts`) handled review jobs with no state change for 15 min in the last hour; label `action`: `requeued` (new `review.requested` via `message_outbox`) or `failed` (given up after 3 re-enqueues). Resolves by itself after 1h.
1. Which jobs: worker log `Stuck review jobs reconciled` (`requeuedJobIds`, `failedJobIds`); or `SELECT id, status, attempts, reconcile_count, last_error, state_changed_at FROM review_jobs WHERE reconcile_count > 0 ORDER BY state_changed_at DESC LIMIT 20;`
2. Why the message was lost: `MessageOutboxDeadLetters` (relay never published), `ReviewDeadLetterQueueNotEmpty` (broker delivery-limit), a deleted queue. Or not lost: `ReviewQueueBacklog` firing too = backlog older than 15 min (prefetch 1 on Ollama) → duplicates, no extra generations; `failed` then means a false failure after ≥ 45 min.
3. `failed` jobs: the user can POST again (a failed job doesn't block a new one).

### ReviewQueueBacklog

More than 50 ready messages in `reviews.generate` for 10 minutes: consumers slower than producers (threshold is a guess).
1. `review_deliveries_total` by outcome: mostly `lease_busy`/`retry_scheduled` → generator failing or slow (`review_generation_duration_seconds`); mostly `succeeded` → capacity (prefetch 4 per worker; more workers).
2. Consumers present? (`ReviewConsumersMissing`).

### DocumentIngestDeadLetterQueueNotEmpty

`documents.ingest.dlq` holds messages (P7.4). Only undeliverable work lands here: `x-death[0].reason` = `rejected` (handler: unparsable body, or a version newer than the row → not written by our producer) or `delivery_limit` (worker crashed 10× before acking — e.g. OOM on a large document). Given-up versions never come here (→ DocumentIngestFailures).
1. Inspect as for reviews (management UI → Get messages, "Nack message requeue true"); note `documentId`/`version`.
2. Per document: `SELECT id, source, version, indexed_version, failed_version, attempts, locked_until, last_error FROM documents WHERE id = '<documentId>';` — `indexed_version ≥ version` = nothing to do; otherwise it is pending with nothing queued (no reconciliation): fix the cause, then `scripts/ingest-documents.ts --force <source>` (new version, new message).
3. Purge once every message is accounted for (`rabbitmqctl purge_queue documents.ingest.dlq`).

### DocumentIngestFailures

The ingestion consumer gave up on a document version in the last 15 minutes (`document_ingest_deliveries_total{outcome="failed|exhausted"}`). The message was acked; the row has `failed_version = version`. Resolves by itself after 15 minutes.
1. `SELECT source, version, failed_version, attempts, last_error FROM documents WHERE failed_version IS NOT NULL ORDER BY updated_at DESC LIMIT 20;`
2. `failed` = permanent: `RagInputError` (chunking produced an empty chunk), non-retryable embed (Ollama 400/404: model not pulled — `ollama pull nomic-embed-text`; wrong dimensions = profile mismatch), Gemini stub refusal (worker started with `EMBEDDING_PROVIDER=gemini` should not consume at all — check the startup log). `exhausted` = 5 transient failures: Ollama/Qdrant down or slower than the 120 s deadline (`document_ingest_duration_seconds`, `rag_stage_duration_seconds{operation="ingest"}`).
3. After the fix: `scripts/ingest-documents.ts --force <source>` (a new version clears `failed_version`).

### MessageOutboxBacklogTooOld

Oldest unpublished `message_outbox` row is older than 2 minutes: the relay can't publish.
1. `RabbitMqDown` / `WorkerDown`?
2. `message_outbox_publish_total{result="returned"}` rising → no queue bound for the routing key (consumer topology not declared; `ReviewConsumersMissing`?).
3. SQL: `SELECT id, routing_key, attempts, available_at, last_error FROM message_outbox WHERE published_at IS NULL AND dead_lettered_at IS NULL ORDER BY available_at LIMIT 20;`

### MessageOutboxBacklogStale

The worker hasn't refreshed the `message_outbox` gauges for over a minute, so `MessageOutboxBacklogTooOld` and `MessageOutboxDeadLetters` are blind.
1. Worker logs: `Message outbox backlog metrics refresh failed` → PostgreSQL.
2. No such log: the relay loop is stuck (a batch waiting on something without its deadline).

### MessageOutboxDeadLetters

The relay gave up on rows after 20 attempts (state from PostgreSQL; survives restarts). For `review.requested` the job stays `queued` forever (review finding 1).
1. `SELECT id, routing_key, attempts, last_error, dead_lettered_at FROM message_outbox WHERE dead_lettered_at IS NOT NULL AND published_at IS NULL ORDER BY dead_lettered_at DESC LIMIT 20;`
2. Fix the cause (`last_error`, usually `unroutable`), then re-queue (SQL in `docs/progress/messaging.md` → P5.4 → Verification; safe: the consumer is idempotent).

### RagGenerationFailing

More than 10% of generations (per `job`, `operation`) fail **after** retries: `answer` → users get 503/502; `review` → jobs retry via TTL queues, then DLQ. Rules: `observability/prometheus/rules/rag.rules.yml` (P7.6).
1. Which `operation`/`job`? `sum by (job, operation, outcome) (rate(rag_stage_duration_seconds_count{stage="generate"}[5m]))`.
2. Attempt outcomes: `retryable_error` (429/5xx, network) vs `timeout` (60 s per attempt) vs `error` (4xx, empty response) — `sum by (outcome) (rate(rag_generation_attempts_total[5m]))`. Logs: `component=gemini-generation` (status + SDK message only).
3. Fault exercise running? `RAG_ANSWER_GENERATOR=fault` in the API env → expected; real Gemini is never called in this lab (stub by default).
4. Upstream outage: nothing to fix locally; answers fail fast after 3 attempts (≈ 3 s backoff). Reviews: check `ReviewQueueBacklog` / DLQ.

### RagUpstreamRetries

More than 20% of generation attempts (cancelled excluded) hit retryable upstream errors for 10 min — retries may still hide it from users, but latency grows (backoff 1 s + 2 s) and every attempt may be billed.
1. Same queries as `RagGenerationFailing` steps 1–2; compare with the provider's status.
2. 429 share high → quota: lower `RATE_LIMIT_*_GLOBAL_PER_MIN` so the limiter rejects before the provider does.

### RateLimitGlobalExhausted

The global bucket of a billable route (`rag_answer`, `movie_review`) rejects requests for 10+ min: clients within their own per-IP limit get 429.
1. Demand or abuse? `sum by (route, outcome) (rate(rate_limit_decisions_total[5m]))`: many `limited_client` too → a few heavy IPs; only `limited_global` → many sources (or one source over many IPs — no auth in this lab, see P7.5 LAB notes).
2. Budget decision, not a fix: raise `RATE_LIMIT_<ROUTE>_GLOBAL_PER_MIN` only if the spend is acceptable; restart the API (env at start, `node --env-file` does not override set variables).

### EnvoyCertExpiringSoon

An Envoy proxy of Gateway `movies` (kind) holds a certificate with < 20 days left for 1 h. `movies-tls` (90 d) is renewed by cert-manager at 30 d left, so this means renewal has been failing for ~10 days — or Envoy did not load the renewed Secret. Rule: `observability/prometheus/rules/envoy.rules.yml`; background `docs/progress/kubernetes.md` → P10.3/P10.4.
1. Which certificate: `kubectl -n gateway get certificate,certificaterequest` (Ready? last CertificateRequest failed?) and `openssl s_client -connect 127.0.0.1:8443 </dev/null 2>/dev/null | openssl x509 -noout -enddate -serial`. If the Secret holds a fresh certificate but Envoy serves the old one → Envoy/EG problem (controller log `failed to process TLS SecretRef`, SDS); otherwise cert-manager.
2. cert-manager: `kubectl -n cert-manager get pods`, controller log; Issuer `movies-ca` Ready (needs Secret `movies-ca`). Renew in place: Certificate status condition `Issuing=True` (`cmctl renew`). **Never delete Secret `movies-tls` under traffic** — 503 `NC` until reissued (P10.3/P10.4).
3. Not movies-tls (still far from expiry): the metric is the minimum over all certificates, assumed to include Envoy's xDS client certificate from Envoy Gateway's certgen → re-run `deploy/k8s/platform/install.sh` (certgen Job) and restart the proxy.

### EnvoyMetricsMissing

A cluster (kind) remote-writes metrics but no Envoy target of Gateway `movies` is up for 5 min (2026-12-13; rule `envoy.rules.yml`). Either the edge is down (every request through :8443 fails) or it is not scraped (Envoy alerts and the "Edge — Envoy" dashboard row are blind). Silent when kind is off (host mode).
1. Edge serving? `curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1:8443/v1/movies` → 200 = scrape problem only; otherwise edge down.
2. Proxy pods: `kubectl -n envoy-gateway-system get pods -l gateway.envoyproxy.io/owning-gateway-name=movies` (Running/Ready?); controller `kubectl -n envoy-gateway-system logs deploy/envoy-gateway` (translation errors drop listeners).
3. Scrape: agent targets (`kubectl -n monitoring port-forward deploy/prometheus-agent 9090` → `/targets`, job `envoy`): no target = discovery keep-rule no longer matches (pod labels `gateway.envoyproxy.io/owning-gateway-*` or port name `metrics` changed after an Envoy Gateway upgrade — `deploy/k8s/monitoring/prometheus.yml`); target down = scrape error (Role in `envoy-gateway-system`, port 19001).

### BoardEventLagHigh

Live board events (write → publish to `movies:board:events`) have p95 > 5 s for 10 min with ≥ 5 events per 5 min (B6, `rules/board.rules.yml`; normal ≤ ~1 s = the outbox poll). Users see other people's changes late; nothing is lost. Inhibited by `RedisDown`, `OutboxBacklogTooOld`, `PostgresDown` (the usual causes). A one-off flush of a backlog (e.g. after Redis was down) does not fire by design.
1. `OutboxBacklogTooOld` / `CacheErrors` pending? → same root cause, follow those.
2. Dashboard "Movies API" → "Cache invalidation outbox": `retry_scheduled` growing = appends failing (not logged per attempt: `SELECT last_error, attempts FROM cache_invalidation_outbox WHERE processed_at IS NULL ORDER BY id LIMIT 5`; Redis `OOM` → `RedisRejectingWritesOOM`); batch duration p95 up = the handler's snapshot query is slow (primary load, `PgPoolWaiting`).
3. Write rate jumped (bulk edits, k6)? A burst drains at ≈ 25 events (batch) per poll per API process — expected, resolves by itself.

### BoardStreamResets

More than 10 % of live board SSE streams ended with `reset` for 10 min (> 3 resets per 5 min; B6). Each reset makes the client reload the board — one board read per viewer, cache permitting. A single burst after a Redis restart (`redis_reconnect`, once per open stream) is expected and does not fire. Inhibited by `RedisDown`.
1. Dashboard row "Live board" → "Resets / min by reason":
   - `redis_reconnect` repeating → the hub's reader keeps reconnecting: Redis flapping or the blocking connection being killed (`timeout` in Redis config, a proxy idle timeout). API log "Board events read failed; retrying".
   - `trimmed` → clients resume from ids already trimmed (MAXLEN ~10000): write rate × reconnect gap exceeds the stream length.
   - `catchup_failed` → reading the missed entries (`XINFO STREAM` / `XRANGE` on the shared client, 100 ms timeout) failed: API log "Board events catch-up failed" with the error; usually Redis slow/unreachable (`CacheErrors` too), otherwise a reply-format change after a Redis/node-redis upgrade (`parseStreamTrimInfo`).
   - `ahead` → the stream was lost/recreated (Redis restarted without persistence, `DEL`): ids restarted below what clients hold. Expect one round, then normal; repeating = something deletes the key.
   - `too_far` → clients away long enough to miss > 1000 events (sleeping laptops at a high write rate); harmless unless constant.
2. Resets should not loop: after `reset` the UI reconnects without `Last-Event-ID` (`web/src/app/core/api/board-events-api.ts`); a loop means a client that keeps the old id (custom client, old UI build).

### PgWalArchivingFailing

`archive_command` (`pgbackrest … archive-push`) keeps failing and no segment was archived for 5 min (C5, `rules/postgres-archiving.rules.yml`). PITR cannot reach past the first unarchived segment, and PostgreSQL keeps every unarchived segment in `pg_wal` until the disk is full. Guide: `docs/backup-restore.md`.
1. Why: PostgreSQL server log (`archive command failed with exit code …` + pgBackRest's stderr) — pgBackRest writes no `archive-push` log file here (C1). `psql -c "SELECT * FROM pg_stat_archiver"`: `last_failed_wal`, `last_failed_time`.
2. Usual causes: repo path missing/unwritable or disk full (`df -h ~/software/postgresql/pgbackrest`), wrong `--config`/stanza after a change, `archive_command` edited (`SHOW archive_command`), pgBackRest upgraded (`pgbackrest version`), a segment already in the repo with different content (pgBackRest refuses to overwrite — a second cluster pushing to the same stanza?).
3. Test the command by hand: `pgbackrest --stanza=demo check` (forces a WAL switch and waits for it in the archive).
4. After the fix the archiver catches up on its own (the `.ready` files are pushed in order); watch `archived_count` rise and `pg_wal_size_bytes` fall. Take a new full backup if the archive was broken long: the old backup + broken chain is not restorable past the gap.

### PgWalArchiveStale

WAL is being written but no segment was archived for > 10 min, without archive failures (C5): `archive_command` hangs (pgBackRest waiting on a lock, a slow/unresponsive repo), or the archiver process is stuck. Effect as above — PITR window frozen, `pg_wal` growing. Blind while no standby is connected (the WAL position comes from `pg_stat_replication`).
1. `SELECT pid, backend_type, wait_event_type, wait_event, state FROM pg_stat_activity WHERE backend_type = 'archiver';` and `ps aux | grep 'archive-push'` — a long-running push?
2. `pg_ls_archive_statusdir()` → how many `.ready` are waiting (`SELECT count(*) FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready'`).
3. Kill a hung `pgbackrest archive-push` process: the archiver retries the segment. pgBackRest locks: `~/software/postgresql/pgbackrest` lock files / `/tmp/pgbackrest/` (stale lock after a crash).

### PgWalDirectoryLarge

`pg_wal` above 2 GiB for 10 min (C5; normal ≈ 300 MB). Something retains WAL: the archiver (see the two alerts above) or a replication slot (`PostgresReplicationSlotRetainingWal`, `PostgresReplicationSlotInactive`; `max_slot_wal_keep_size = -1` here). The disk filling is the user-facing risk — this alert is never inhibited.
1. `SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots;`
2. `SELECT count(*) FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready';` (archiver backlog)
3. Never delete files in `pg_wal` by hand — fix the cause; PostgreSQL removes them at the next checkpoint.

### PgArchiverMetricsMissing

postgres_exporter is up and connected but exposes no `pg_stat_archiver_*` (C5): the archiving alerts are blind. Most likely an exporter upgrade renamed or dropped the built-in archiver query — compare `curl -s localhost:9090/api/v1/label/__name__/values | tr ',' '\n' | grep archiv` with the names in `rules/postgres-archiving.rules.yml`.

### RateLimiterUnavailable

Limiter calls to Redis fail; the two billable routes answer 503 `RATE_LIMIT_UNAVAILABLE` (fail-closed, owner decision P7.5). Cache paths and readiness are unaffected.
1. `RedisDown` / `CacheErrors` firing too? → Redis outage, see `RedisDown`.
2. Only this alert: script problem → API logs (`RATE_LIMIT_UNAVAILABLE`, `err` cause: `NOSCRIPT` loop, `RateLimiterError: unexpected reply`, command timeout 1 s).
3. Recovery is automatic when Redis answers again (client reconnects with jitter; the script reloads on `NOSCRIPT`).

---

### Watchdog

Always firing by design (`rules/watchdog.rules.yml`, P1.3). Alertmanager routes it to `node scripts/deadman.ts` on the host every minute (`group_interval`/`repeat_interval` 1m, `send_resolved: false`). The alarm is the **absence** of beats: the receiver prints `ALARM` after `DEADMAN_TIMEOUT_S` (180 s) without one.
Expected detection: Alertmanager down → ~timeout (3 min); Prometheus down → Alertmanager keeps the last Watchdog until its `endsAt` (Prometheus sends 4 × max(eval interval, 1m) = 4 min ahead), so ~4 + 3 = ~7 min.
1. `docker compose … ps prometheus alertmanager` — both up? Prometheus `/-/ready`, Alertmanager `/-/ready`.
2. Prometheus UI → Alerts: `Watchdog` firing? If not, rule evaluation is broken (rule file not loaded, evaluation errors in `prometheus_rule_evaluation_failures_total`).
3. Alertmanager: `alertmanager_notifications_failed_total{integration="webhook"}` / logs — webhook unreachable (`host.docker.internal:9099`)? Receiver not running?
LAB: nobody watches the receiver; production uses an external heartbeat service in another failure domain.

## Alert inventory (P1.0, 2026-12-12)

Which alerts have been **seen firing live** (Prometheus/Alertmanager, not promtool). Sources: drill log below, `docs/progress/*.md`, and the owner's Prometheus query `count by (alertname) (count_over_time(ALERTS{alertstate="firing"}[7d]))` on 2026-12-12 (7d retention → older events invisible; the value is the number of distinct label sets, not a duration). promtool unit tests exist for every rule file; "not seen" means only "never observed live".

| Alert | Live evidence | Status |
| --- | --- | --- |
| `Watchdog` (P1.3) | always firing; heartbeat loss detected live with Alertmanager stopped 2026-12-12 (ALARM 55 s after stop with a 60 s timeout) | ✅ (Prometheus-stopped case not run) |
| `MoviesApiDown` | drill 2026-11-19 (fire 62 s pending, resolve ~10 s); ALERTS 7d | ✅ fired + resolved |
| `RedisDown` | drill 2026-11-17 (62 s, resolve 20 s); ALERTS 7d | ✅ |
| `CacheErrors` | drill 2026-11-17 (300 s, resolves after the 5m window); ALERTS 7d | ✅ |
| `PostgresReplicaReplayStalled` | P3.6f 2026-12-11 (`postgres.md`); ALERTS 7d | ✅ |
| `WorkerDown` | ALERTS 7d only — no drill record (likely the worker stopped during P2 runs; hypothesis) | ◐ fired, resolve/timing not recorded |
| `RateLimiterUnavailable` | ALERTS 7d only — no drill record (likely P4.3 stalled-Redis drills; hypothesis) | ◐ |
| `PostgresDown` | fired 2026-11-17 only as a **false positive** (exporter pointed at a non-existent DB) | ◐ real outage not seen → P1.2 |
| `OutboxBacklogTooOld` | — | ⏳ P1.4 |
| `HighErrorRatio`, `HighLatencyP99`, `MoviesListAvailabilityBudgetBurnFast/Slow`, `MoviesListLatencyBudgetBurnFast/Slow` | — | ⏳ P1.5 (fast only; slow burn needs hours/days) |
| `PgPoolWaiting` | — (P3.5 lock drill: alert not recorded) | ⏳ candidate in P1.5 |
| `OutboxBacklogStale`, `OutboxDeadLetters` | — | ⏳ not planned in P1 |
| `RabbitMqDown`, `ReviewConsumersMissing`, `ReviewQueueBacklog`, `ReviewDeadLetterQueueNotEmpty`, `MessageOutboxBacklogTooOld/Stale`, `MessageOutboxDeadLetters`, `DocumentIngestFailures`, `DocumentIngestDeadLetterQueueNotEmpty`, `ReviewJobsReconciled` (P5.4b, 2026-12-13) | — (P5 live drills deferred) | ⏳ P5 open items |
| `RagGenerationFailing`, `RagUpstreamRetries`, `RateLimitGlobalExhausted`, `RagAnswer*BudgetBurn*` | — (P7.6 drills deferred) | ⏳ P7 open items |
| `RedisRejectingWritesOOM` | — (P4.4: not seen firing) | ⏳ P4 open items |
| `PostgresReplicaLagHigh`, `PostgresReplicationSlotInactive`, `PostgresReplicationSlotRetainingWal`, `PostgresReplicationMetricsMissing` | — | ⏳ P3 open items |
| `ExporterDown` | — | ⏳ cheap: stop one exporter (candidate in P1.2) |
| `EnvoyCertExpiringSoon`, `EnvoyMetricsMissing` (2026-12-13) | — (kind only) | ⏳ P10 open items |
| `BoardEventLagHigh`, `BoardStreamResets` (B6, 2026-12-14) | — | ⏳ live board B7 drills |
| `PgWalArchivingFailing` (C5) | drill 2026-12-14: pending +4.5 min, firing +6.6 min after `archive_command = false`, resolved 23 s after the restore (`docs/progress/backup.md` → C5) | ✅ fired + resolved |
| `PgWalArchiveStale`, `PgWalDirectoryLarge`, `PgArchiverMetricsMissing` (C5, 2026-12-14) | — (Stale went pending as a duplicate in the drill → fixed) | ⏳ |

## Drill log

_(date · drill · fired after · resolved after · notes)_

- 2026-11-17 · Redis stopped (`brew services stop redis`, GET every 10s, ~7 min) ·
  `RedisDown` pending 15:28:17 → firing after 62s → resolved 20s after Redis was back;
  `CacheErrors` firing after 300s (`for: 5m`), resolves only after the 5m `rate()` window
  drains (~5 min after recovery) · `/readyz` stayed 200 with `redis=down` the whole time;
  no `HighErrorRatio`/`MoviesApiDown` → readiness design confirmed (Redis never fails it).
  End-to-end detection: Redis down ~15:28:04 → firing 15:29:19 (~75s = scrape 15s +
  eval 15s + `for: 1m`).
- 2026-11-17 · finding, not a drill · `PostgresDown` firing since 14:21:17 while `/readyz`
  showed both PG pools up → `pg_up == 0` means the **exporter** cannot connect (auth/DB
  name/pg_hba), not that PostgreSQL is down. Exporter log: `pq: database "movies" does not
  exist` — `PG_EXPORTER_DATABASE` defaulted to a guessed name in `env.example`. Network,
  pg_hba and the `movies_monitor` password were fine ("Established new database
  connection"). Fix: use the app's `PG_DATABASE`; template no longer has a default.
  After recreating the exporter: `PostgresDown` firing → resolved at 15:40:34.
  Lesson: `pg_up == 0` covers both "PostgreSQL down" and "exporter misconfigured"; always
  cross-check with `/readyz` and exporter logs (runbook step 2).
- 2026-11-17 · dashboard validation, not a drill · `scripts/load-test.ts` (GET, one URL) +
  5 PATCHes 10s apart · owner: all panels showed data and matched the expected behaviour
  (5xx = 0, cache mostly `hit` with `miss` after each PATCH, outbox `processed`, pool
  `waiting` = 0, all targets up). Follow-up (static review, not yet re-checked in Grafana):
  "Redis memory / evictions" had no evictions query → added
  `rate(redis_evicted_keys_total)` on the right axis; outbox events panel switched from
  `rate()` (rare events looked like ~0) to `increase()` per non-overlapping 1m interval,
  bars, legend total.
- 2026-11-19 · App stopped (Ctrl+C on `npm run dev`, graceful) · `/readyz` unreachable
  first seen 16:50:37 (watcher polls every 5s, so the stop was 16:50:32–37) →
  `MoviesApiDown` pending 16:50:46 → firing 16:51:47 (62s pending, ~70–75s end to end =
  failed scrape + eval + `for: 1m`) · app restarted, `/readyz` 200 at 16:55:09 → resolved
  16:55:19 (~10s, one scrape + eval) · no other alert seen in the watcher while the target
  was down (app-metric alerts have no series → empty result). Not checked: Targets error
  text, absence of false alerts 5–15 min after restart (counter reset), variants 1b
  (shutdown delay window) and 1c (`kill -STOP`, hung process).
- 2026-11-19 · finding, not a drill · **PostgreSQL restart crashed the app.**
  `brew services stop` → `Unhandled 'error' event … terminating connection due to
  unexpected postmaster exit` → process exit. Cause: no `error` listener on the pg pools;
  node-postgres emits `error` on the pool when an idle client loses its connection, and an
  unhandled EventEmitter `error` throws. Impact: any PG restart/failover kills every app
  instance instead of making it not-ready (in K8s: restart loop instead of 503 from
  `/readyz`). Fix: `handleIdleClientErrors()` in `src/infrastructure/postgres.ts` logs
  pool/code/message only (pg-pool attaches `err.client`, which holds the password, and
  pino's err serializer would log it) + regression test `postgres.test.ts` (mutation-checked).
  Live re-check (owner): `pg_terminate_backend` on `application_name = 'movies-api:primary'`
  → two log lines (`pool=write` and `pool=read`, `code=57P01`), no credentials, process kept
  serving requests, `/readyz` → `ready` with both PG pools `up` (new connections opened). Side finding: the read pool also connects as `movies-api:primary` →
  `PG_REPLICA_*` is not set, the app does not use the local replica.
  Also: `brew services stop` ended with "unexpected postmaster exit" → not a clean fast
  shutdown (hypothesis: launchd SIGTERM = smart shutdown, then SIGKILL); decide how to stop
  PG before the `PostgresDown` drill.
- 2026-12-12 · P1.2 PostgreSQL stopped, run 1 (partial) · stop: `launchctl bootout
  gui/$UID/homebrew.mxcl.postgresql@17 &` + 1 s later `pg_ctl stop -m fast` → clean stop in
  ~1 s (no "unexpected postmaster exit"; launchd's `keepalive` defeated by the bootout) ·
  down 07:20:46–07:24:21 UTC (3.5 min — shorter than planned) · `/readyz` 503 with
  `postgres_write=down`, `postgres_read=up` (read target = replica, still running) ·
  `PostgresDown` pending 16 s after stop → firing after 62 s; `OutboxBacklogStale` and
  `MessageOutboxBacklogStale` firing after 122 s pending (~3.2 min after stop);
  `HighErrorRatio` pending at +45 s, never fired (PG back before its `for: 5m`) · app
  survived (2026-11-19 fix holds) · **finding: GET by id returned 500, not 503** —
  connection-refused errors are not mapped by `fromDatabaseError` (`src/utils/errors.ts`
  maps only `55P03`, statement timeout, pool timeouts) · not proven: inhibition (Alertmanager
  checked before the Stale alerts fired: only `PostgresDown`), resolve timings (watcher
  summary not captured). After `brew services start` the launchd label is
  `sh.brew.postgresql@17` (was `homebrew.mxcl.…`) — check `launchctl list | grep postgres`
  before the next bootout. Fix: refused/lost PG connections → 503 (`fromDatabaseError`,
  unit-tested; not re-checked live — run 2 skipped by the owner).
- 2026-12-12 · P1.1 inhibition, synthetic (owner) · posted `PostgresDown`,
  `OutboxBacklogStale`, `HighErrorRatio` (label `drill=p1-1`) to `/api/v2/alerts` →
  `OutboxBacklogStale suppressed inhibitedBy=1`, `PostgresDown` and `HighErrorRatio` active
  (symptoms are never inhibited). Proves the Alertmanager config, not the timing in a real
  outage.
- 2026-12-12 · P1.3 Watchdog, Alertmanager stopped (owner, receiver with
  `DEADMAN_TIMEOUT_S=60`) · first heartbeat 11 s after the receiver started (bound to
  127.0.0.1 → `host.docker.internal` from the container reaches the host loopback on Docker
  Desktop: hypothesis confirmed) · last beat 08:08:24, Alertmanager stopped 08:08:33 →
  `ALARM` 08:09:28 (64 s after the last beat, 55 s after the stop) · started 08:09:32 →
  `RECOVERED` 08:10:25 (53 s: Prometheus re-sends the firing Watchdog within its 1m resend
  delay, `group_wait: 0s`). Not run: Prometheus-stopped case (expected ~4 min `endsAt` +
  timeout; skipped by the owner).
