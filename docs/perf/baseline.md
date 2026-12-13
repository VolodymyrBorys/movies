# Performance baseline (P2)

_Started: 2026-11-22 · Branch `p2-k6-baseline` · Scope of this step: P2.0 smoke, P2.1 cached reads, P2.2 cold reads._
_Status: **P2.0 smoke passed** (2026-11-22); P2.1 cached 100–1600 req/s done, k6 side only (2026-11-23), re-run 800/1600 with server side (2026-12-11); P2.2a cold done (no knee to 1600, 2026-12-11); P2.2b Redis-down → replica done (2026-12-11); P2.2c stalled Redis done (2026-12-11); P2.2d repeatability done (2026-12-11); **P2.8 report written (2026-12-11, section "P2.8 report")**; P2.3/P2.4 skipped, P2.6/P2.7 deferred (owner) (k6 is run by the owner; the assistant sandbox can't reach local ports)._

## What these numbers are (and are not)

- k6, the API, PostgreSQL, Redis and the observability stack run **on one laptop** and compete for CPU. Results are **relative**: which resource gives out first, how latency behaves past the knee, before/after comparisons. They are **not** per-pod capacity (that needs separate hosts: P9/P11).
- Open model (`constant-arrival-rate`): the offered rate doesn't drop when the server slows down, so tail latency isn't hidden (coordinated omission). A run with `dropped_iterations > 0` didn't reach its rate → invalid (k6 was the bottleneck, or `MAX_VUS` too low).
- Writes: none in P2.0–P2.2. RAG endpoints are never load-tested (billable).

## Setup (owner)

1. k6 installed: `k6 v2.4.0` (Homebrew, 2026-11-22). Types: `@types/k6@2.3.1` (devDependency, exact).
2. Start PostgreSQL, Redis and the observability stack (`npm run obs:up`).
3. Start the API **without** `--watch` and without logs in the terminal (pino-http logs every request at `info`; printing them to a terminal costs far more than writing to a file):
   ```
   node --env-file-if-exists=.env src/server.ts > "$TMPDIR/movies-api.log" 2>&1
   ```
   Keep `LOG_LEVEL` as it is in `.env` (request logging is part of the real cost; turning it off is a separate experiment).
4. Note the machine: CPU model / cores, RAM, `PG_POOL_MAX` (default 10), Node version.

## Runs

All commands from the repo root. Scenarios are TypeScript (`load/k6/*.ts`): k6 v2 runs them directly; type check with `npx tsc -p load/k6` (needs `@types/k6`). Parameters go through `-e NAME=value` (`k6 inspect` ignores shell env vars; `-e` works for every command). `k6 inspect -e RATE=… load/k6/<scenario>.ts` shows the resolved options without sending requests. Every run writes `docs/perf/runs/<UTC time>-<scenario>-<RUN_LABEL>.json` (full k6 summary + params + Prometheus window `measuredFrom .. finishedAt`) and prints a compact summary. Exit code 99 = a threshold failed (expected past the knee).

### P2.0 smoke

```
k6 run load/k6/smoke.ts
```
Pass: all checks 100%, no failed requests. Then check Grafana shows the traffic.

Result (owner, 2026-11-22 18:07Z): 180 requests, failed 0%, checks 100%, p95 7.97 ms, p99 22.46 ms, dropped 0 → `runs/2026-11-22T18-07-55-311Z-smoke.json`. Earlier failed runs: `/readyz` 503 `shuttingDown: true` because the API ran under `npm run dev` (`--watch`) — use the command from Setup step 3.

### P2.1 cached reads (stairs)

One rate per run, 2 min each (Prometheus scrapes every 15 s → ≥ 8 points per step):
```
for r in 100 200 400 800 1600; do
  k6 run -e RATE=$r -e DURATION=2m -e RUN_LABEL=r$r load/k6/read-cached.ts; sleep 30
done
```
Stop climbing when p99 > 250 ms, errors > 0.5% or `dropped_iterations > 0`; then bisect between the last good and the first bad rate. If k6 runs out of VUs: `-e MAX_VUS=<n>` (VUs needed ≈ rate × latency in seconds).

### P2.2 cold reads (plan revised 2026-12-11)

Since P3.6 the read target depends on Redis (`movies.service.ts`): a miss with a working Redis reads the **primary** (the page is cached); when Redis fails, every list read — not only misses — goes to the **replica** (nothing is cached). So P2.2 is three measurements:

| Step | Path measured | Load | Redis |
| --- | --- | --- | --- |
| P2.2a | cold reads on the primary (+ `SET` of the page) | `read-cold.ts`, commands below | up |
| P2.2b | Redis outage capacity: all list reads on the replica | `read-cached.ts`, stairs from 100 req/s | stopped for the run |
| P2.2c | stalled Redis under load: 100 ms reply timeout + replica (P4 open item) | `read-cached.ts` at one P2.2b rate | `CLIENT PAUSE` during the run (`scripts/p4-redis-pause-drill.sh`) |
| P2.2d | repeatability | 3 runs near the knee of a and b | as a / b |

P2.2a:
```
for r in 50 100 200 400; do
  k6 run -e RATE=$r -e DURATION=2m -e RUN_LABEL=r$r load/k6/read-cold.ts; sleep 90
done
```
- `setup()` walks 2000 pages (`limit=100`) before the measured part; the script refuses to start when `RATE × DURATION` exceeds the unique keys (2000 × 50 = 100 000) — raise `COLD_CURSOR_PAGES` for longer/faster runs.
- `sleep 90` > list TTL (60 s + jitter): the previous run's keys expire, so repeating the same rate is cold again without `FLUSHDB`.
- Valid only if cache hits stay ~0 during the window (query below).

P2.2b (Redis is a Homebrew launchd service with `KeepAlive`: `SHUTDOWN`/`kill` is undone in ~10 s — unload it):
```
brew services stop redis && sleep 3 && ! redis-cli PING && \
for r in 800 1600; do
  redis-cli PING >/dev/null 2>&1 && { echo "Redis is UP — run invalid"; break; }
  k6 run -e RATE=$r -e DURATION=2m -e PRE_VUS=300 -e MAX_VUS=600 -e RUN_LABEL=redis-down-r$r load/k6/read-cached.ts; sleep 30
done
brew services start redis
```
Valid only if `perf-window` shows cache `error` ≈ requests, hit 0, Redis commands/s ≈ 0, and the read pool in use. Expected side effects: `RedisDown`/cache alerts fire; `POST /v1/rag/answer` and the review POST answer 503 (fail-closed limiter) — not exercised here.

### P7.5 rate limit (proof, not a baseline)

`POST /v1/rag/answer` above the limit from one client; the scenario computes the expected number of allowed requests from the token-bucket formula and fails if the count is off (details and preconditions in the header of `load/k6/rate-limit.ts`: RAG configured, Gemini stub, no answer POST for ≥ 60 s before a run, k6 `-e` limits = the API's env).
```
npm run k6:ratelimit -- -e RATE=5 -e DURATION=2m -e RUN_LABEL=ip
# global bucket binds: API with RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN=600, then (after ≥ 60 s)
npm run k6:ratelimit -- -e RATE=5 -e DURATION=2m -e PER_IP_PER_MIN=600 -e RUN_LABEL=global
```
Pass: `rl_allowed` within the printed range (defaults: 30 ± 4 of 600; global run: 180 ± 11), all others 429 with `Retry-After`, `http_req_failed` 0 (200/429 are expected), p99 of 429s < 50 ms, dropped 0. Server side over the run window: `increase(rate_limit_decisions_total{route="rag_answer"}[…])` by `outcome` matches k6 (`limited_client` in the first run, `limited_global` in the second), `error` 0.

Results (owner, 2026-12-02): `ip` → **pass**: 29 allowed (30 ± 4), 571 × 429, p99 of 429s 12.3 ms, failed 0, dropped 0 (`runs/2026-12-02T18-44-45-440Z-rate-limit-ip.json`). `global` → **fail** on `rl_allowed`: 28 allowed instead of 180 ± 11 (`runs/…18-47-32-922Z-rate-limit-global.json`); everything else green (p99 of 429s 11.1 ms). Diagnosis (assistant, from the numbers; Prometheus not checked): the API still ran with the per-IP default 10 (28 ≈ 8 + 120 s × 10/60 — the bucket held ~8 tokens because the run started 47 s after the previous one, < 60 s). Not a limiter defect. Scenario hardened: every response's `RateLimit-Limit` must equal `PER_IP_PER_MIN`. Re-run `global` (owner, API restarted as `RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN=600 npm run dev:otel`) → **pass**: 180 allowed (180 ± 11), 421 × 429, p99 of 429s 7.7 ms, failed 0, checks 100% (incl. `RateLimit-Limit` = 600), dropped 0 (`runs/2026-12-02T18-58-20-639Z-rate-limit-global.json`). Prometheus `rate_limit_decisions_total` not compared.

### P7.6 RAG answer fault drills (exercises, not a baseline)

`load/k6/rag-answer.ts` (`npm run k6:rag -- -e MODE=<mode>`): one mode per run against the fault-injecting fake Gemini client — never real Gemini. Mode table, API env per mode and preconditions are in the script header. Order: `healthy` first (proves the fault client is active and the question gets a non-empty context), then `flaky`, `storm`, `deadline`, `cancel`. Restart the API with the mode's env before each run, e.g.:
```
RAG_ANSWER_GENERATOR=fault RAG_FAULT_LATENCY_MS=2000 RAG_FAULT_FAILURE_RATE=1 npm run dev:otel
npm run k6:rag -- -e MODE=storm -e RUN_LABEL=storm
```
Rules must be loaded first (`curl -X POST localhost:9090/-/reload`); watch alerts with `node scripts/watch-alerts.ts`, the Movies API dashboard row "RAG answer & rate limiting (P7)".

Expected alerts (assistant's derivation from the rules, not observed yet; 6/min = 0.1 req/s; Prometheus scrape/eval 15 s):

| Mode | k6 pass | `RagGenerationFailing` | `RagUpstreamRetries` | `RagAnswer*BudgetBurnFast` | Why |
| --- | --- | --- | --- | --- | --- |
| healthy | all 200, model `fault`, p95 < 5 s | — | — | — | baseline |
| flaky (F=0.3) | all 200/503, ≥ 90% 200 | silent (≈ 2.7% fail after retries < 10%) | **fires** ~11–13 min (retryable share ≈ 30% > 20%, `for: 10m`) | silent (5xx ≈ 2.7%, > 5 s ≈ 9% — both under 14.4× budget) | retries hide the upstream fault from users: warning only |
| storm (F=1) | all 503 `DEPENDENCY_UNAVAILABLE` in 3L+3 s .. +3.5 s | **fires** ~6–8 min (rate[5m] + `for: 5m`) | **fires** ~11–13 min | availability **and** latency fire when the 1h traffic guard (> 0.02 req/s = 72 requests in the last hour) is met: ~12 min of storm, sooner after a recent `healthy`/`flaky` run | every answer is 5xx and takes ~9 s > 5 s |
| deadline (L=31 s) | all 504 `DEADLINE_EXCEEDED` at 30..33 s | silent (deadline → generation `cancelled`, not `error`) | silent (attempt `cancelled`) | silent with the default 5 m (20 requests < 72/h guard); with `-e DURATION=20m` both fire at ~18 min | a deadline is invisible to the generation alerts; only the SLO sees it |
| cancel (client 1 s) | every request a k6 timeout (status 0, error 1050) | silent | silent | silent | see hypothesis below |

**Hypothesis to check in `cancel` (assistant, from code, not observed):** `metricsMiddleware` (`src/infrastructure/metrics.ts`) records a request on `res 'finish'`; when the client is already gone, Node likely never emits `finish`, so the 499 does **not** reach `http_requests_total` — cancelled answers would then be invisible to HTTP RED metrics and the SLO, and visible only in `rag_*` (`outcome="cancelled"`) and logs. Expected: `increase(http_requests_total{route="/v1/rag/answer",status_code="499"}[…])` absent/0 while `rag_stage_duration_seconds_count{outcome="cancelled"}` ≈ k6 request count.

Server-side checks over the run window (`measuredFrom .. finishedAt` in the summary; use `increase(…[<run length>])` at `finishedAt` + 30 s):

| Signal | PromQL | Expected |
| --- | --- | --- |
| Responses by status | `sum by (status_code) (increase(http_requests_total{job="movies-api",route="/v1/rag/answer"}[20m]))` | ≈ k6 counts per status (except `cancel`, see above) |
| Generations after retries | `sum by (outcome) (increase(rag_stage_duration_seconds_count{job="movies-api",stage="generate",operation="answer"}[20m]))` | healthy: `ok`; storm: `error` = requests; deadline/cancel: `cancelled` |
| Attempts | `sum by (outcome) (increase(rag_generation_attempts_total{job="movies-api",operation="answer"}[20m]))` | storm: `retryable_error` = 3 × requests; flaky: `retryable_error` ≈ 0.42 × requests |
| Cancelled stages | `sum by (stage) (increase(rag_stage_duration_seconds_count{job="movies-api",outcome="cancelled"}[2m]))` | cancel: sum ≈ k6 requests (embed/search under Ollama load, else generate) |
| Skipped | `increase(rag_generation_skipped_total{job="movies-api"}[20m])` | 0 in every mode |
| Limiter | `sum by (outcome) (increase(rate_limit_decisions_total{job="movies-api",route="rag_answer"}[20m]))` | only `allowed` |

Results (owner, 2026-12-03): only `healthy`, three failed runs, all on preconditions (empty collection, then the Gemini stub instead of the fault client) — details in `docs/learning/current-phase.md` → P7.6. The remaining drills are **deferred** (owner); the alert expectations above are unobserved.

### P7.4 Ollama contention (search during ingestion; measurement, not a baseline)

`load/k6/search-contention.ts` (`npm run k6:contention`): `POST /v1/knowledge-base/search` at 2/s in a `baseline` window (0–60 s, no ingestion) and a `contention` window (90–180 s) while the owner's loop re-ingests `eval/corpus` with `--force` (command and preconditions in the script header: worker with `EMBEDDING_PROVIDER=ollama`, API with RAG config). A probe of the worker's `document_ingest_chunks_total` every 5 s proves the windows: no growth in `baseline`, growth in ≥ 80% of `contention` probes. Latency and 504 are reported, not thresholds.

Results (owner, 2026-12-03, `runs/2026-12-03T13-12-40-717Z-search-contention.json`; worker prefetch 2, up to 32 concurrent embeds per document):

| Window | n | med | p95 | p99 | max | failed | 504 | ingest-active probes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| baseline | 120 | 34.9 ms | 42.1 ms | 365.5 ms | 942.8 ms | 0% | 0 | 0% |
| contention | 180 | 77.9 ms | 911.0 ms | 1072.0 ms | 1105.4 ms | 0% | 0 | 72.2% |

- Run status: **fail** on the control `ingest_active{window:contention}` (72.2% < 80%) — the loop slept 10 s between ~12 s rounds, so ~¼ of the window had no ingestion. The latency numbers are valid but diluted (contention effect understated). Loop changed to `sleep 1` (not re-run).
- **Contention confirmed for latency:** p95 42 → 911 ms (~22×), median ~2×; search waits behind ingest embeds in Ollama's queue.
- **Deadline not reached at this load:** max 1.1 s vs the 5 s search deadline, 0 × 504. Not proven for higher search rates, larger documents or higher prefetch.
- Baseline tail (p99 365 ms, max 943 ms with no ingestion) is unexplained; hypothesis: Ollama model (re)load after `keep_alive` expiry on the first requests. Not checked.
- ~~No change to ingestion concurrency~~ → bounded 2026-12-13 (`67e2d65`), re-run below.

Re-run with the bound (owner, 2026-12-13, `runs/2026-12-13T14-55-59-843Z-search-contention.json`; worker prefetch 2, at most 2 concurrent embeds per document = ≤ 4 in Ollama's queue; kind worker scaled to 0; the back-to-back ingest loop from the script header):

| Window | n | med | p95 | p99 | max | failed | 504 | ingest-active probes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| baseline | 121 | 34.5 ms | 48.1 ms | 51.5 ms | 430.4 ms | 0% | 0 | 0% |
| contention | 181 | 58.3 ms | 105.9 ms | 118.6 ms | 124.0 ms | 0% | 0 | 100% |

- Run status: **pass** (both controls). Three earlier runs that day failed the control (0–5.6%) because of the procedure, not the bound (kind worker consumed most documents; `sleep 1` rounds superseded each other) — summaries kept out of the repo.
- **Contention p95 911 → 106 ms** (×22 → ×2.2 over its baseline), max 1.1 s → 124 ms, with MORE overlap than the 2026-12-03 run (100% vs 72% of probes) — the bound works as predicted: a query embed now waits behind ≤ 4 ingestion embeds instead of up to 64.
- Ingestion cost (owner metrics, same day): avg 2.24 s per document vs 2.05 s before (means over different runs), 0 failed/exhausted/retry — consistent with Ollama serving embeds almost serially (the bound removes queueing, not throughput). Not measured: ingestion throughput inside this run.
- Caveats: one run per condition (P2.2d: p95 repeatable ±10%, p99 ×1.5–1.7); 2 req/s only; the baseline max 430 ms is the same unexplained first-request tail as before (hypothesis: model load).

### Repeatability

Each rate near the knee: 3 runs (`RUN_LABEL=r400-1`, `-2`, `-3`). Agreed variance (hypothesis, revisit after the first runs): p95 within ±10% across runs.

## Server-side queries (Prometheus, window = `measuredFrom .. finishedAt` of the run)

`node scripts/perf-window.ts docs/perf/runs/<run>.json [...]` (read-only; `--dry-run` prints the queries) runs the equivalent of these over the run's window and prints a result-table row plus details: k6 vs server request count, server 5xx/p99, cache results, pool max by state, primary `pg_stat_activity`, Redis commands/s, RSS. App series are filtered to `job="movies-api",cluster=""` (host API; `PERF_APP_SELECTOR` to change). Run it after each run, while Prometheus still holds the window.

| Signal | PromQL |
|---|---|
| Throughput | `sum(rate(http_requests_total{job="movies-api",route="/v1/movies"}[1m]))` |
| p99 (from buckets, interpolated) | `histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{job="movies-api",route="/v1/movies"}[1m])))` |
| Share ≤ 250 ms (exact at the bucket edge) | `sum(rate(http_request_duration_seconds_bucket{job="movies-api",route="/v1/movies",le="0.25"}[1m])) / sum(rate(http_request_duration_seconds_count{job="movies-api",route="/v1/movies"}[1m]))` |
| 5xx ratio | `sum(rate(http_requests_total{job="movies-api",route="/v1/movies",status_code=~"5.."}[1m])) / sum(rate(http_requests_total{job="movies-api",route="/v1/movies"}[1m]))` |
| Cache results | `sum by (result) (rate(cache_requests_total{job="movies-api",cache="movies_list"}[1m]))` |
| PG pool | `max by (pool, state) (pg_pool_connections{job="movies-api"})` |
| Event loop lag p99 | `max(nodejs_nodejs_eventloop_lag_p99_seconds{job="movies-api"})` |
| API process CPU (1.0 = one core) | `rate(nodejs_process_cpu_seconds_total{job="movies-api"}[1m])` |
| API memory | `nodejs_process_resident_memory_bytes{job="movies-api"}` |
| PostgreSQL activity | `sum by (state) (pg_stat_activity_count)` (postgres_exporter) |
| Redis commands/s | `rate(redis_commands_processed_total[1m])` |

Notes: k6 p99 vs `histogram_quantile` differ by up to a bucket width (buckets 0.005 / 0.01 / 0.025 / 0.05 / 0.1 / 0.25 / 0.5 … 5 s, `metrics.ts`) — expected, not a bug. Server-side latency excludes network/queueing in k6; a growing gap between the two = time spent before the handler (accept queue, event loop). The HTTP histogram ends at 5 s: a server-side p99 above that is not measurable; k6 still sees it. No host CPU exporter: watch PostgreSQL / k6 CPU in Activity Monitor or `top` during the run and write it down.

## Results

_Machine:_ 16 GB RAM, CPU … (owner to fill) · _k6:_ v2.4.0 · _Node:_ v26.13.1 (assistant's shell; confirm) · _PG_POOL_MAX:_ … · _Dataset:_ 1M movies (`nebula`)

### P2.1 cached

| Rate (req/s) | Achieved | p50 ms | p95 ms | p99 ms | Failed % | Dropped | Cache hit % | API CPU | EL lag p99 | Pool waiting |
|---|---|---|---|---|---|---|---|---|---|---|
| 100 | 99.98 | 1.33 | 2.11 | 4.00 | 0 | 0 | — | — | — | — |
| 200 | 199.95 | 1.12 | 1.71 | 2.73 | 0 | 0 | — | — | — | — |
| 400 | 399.93 | 0.94 | 1.49 | 2.50 | 0 | 0 | — | — | — | — |
| 800 | 799.83 | 0.52 | 0.94 | 1.78 | 0 | 0 | — | — | — | — |
| 1600 | 1599.78 | 0.31 | 0.47 | 1.59 | 0 | 0 | — | — | — | — |

Owner, 2026-11-23 (runs `runs/2026-11-23T*-read-cached*.json`; r100 has no `RUN_LABEL`). k6 side only: server-side columns were not collected (`—`). Cache: `cache_requests_total{cache="movies_list",result="miss"}` = 92 at the end — a cumulative counter since API start (includes smoke/warm-up), so not attributable per run; vs ~372k stair requests the hit ratio was ≈ 99.98% (approximate). No knee up to 1600 req/s; max latency grew 36 → 80 ms while p99 stayed < 3 ms.

### P2.2a cold (primary)

| Rate (req/s) | Achieved | p50 ms | p95 ms | p99 ms | Failed % | Dropped | Cache hit % | API CPU | EL lag p99 | Pool waiting |
|---|---|---|---|---|---|---|---|---|---|---|
| 50 | 48.68 | 3.23 | 6.39 | 12.01 | 0 | 0 | 0.00 | 0.11 | 12.2 ms | write 0 / read 0 |
| 100 | 98.12 | 2.22 | 5.26 | 10.45 | 0 | 0 | 0.00 | 0.13 | 11.9 ms | write 0 / read 0 |
| 200 | 195.95 | 1.97 | 5.16 | 11.11 | 0 | 0 | 0.00 | 0.23 | 14.0 ms | write 0 / read 0 |
| 400 | 392.73 | 1.42 | 4.32 | 10.90 | 0 | 0 | 0.00 | 0.32 | 12.8 ms | write 0 / read 0 |
| 800 | 781.95 | 0.89 | 8.43 | 14.71 | 0 | 0 | 0.00 | 0.28 | 11.1 ms (max 30.9) | write 0 / read 0 |
| 1600 (600 VUs) | 1552.48 | 0.62 | 4.28 | 10.14 | 0 | 0 | 0.00 | — | — (max 28.1) | write 0 / read 0 |

Owner, 2026-12-11 (runs `runs/2026-12-11T10-*-read-cold-r*.json`; server columns from `scripts/perf-window.ts`, API CPU = average cores over the window, peak ≈ average). All runs valid (hit 0, dropped 0) and green.
- **No knee up to 400 req/s** on the cold path: API CPU ≤ 0.32 cores, pool waiting 0, primary `pg_stat_activity` active ≤ 2, server p99 ≤ 16.4 ms. The write pool reached `PG_POOL_MAX` 10 at r200/r400 (max of `total`; `idle` max also 10 — max-over-window of each state, not simultaneous) without waiting.
- k6 vs server request counts agree within 0.8% (server counts include the window edges); every miss read the primary (read pool unused), except r50: 1 cache `error` → 1 replica read (read pool total 1). A Redis error at 50 req/s is unexplained (hypothesis: the 100 ms reply timeout fired once; not checked in the logs).
- Redis commands/s ≈ 3 × rate (version `GET`, page `GET`, `SET`).
- Latency again falls as the rate rises (p50 3.23 → 1.42 ms), as in P2.1.
- "Achieved" is k6's count over the whole test incl. setup, so it reads ~2% low; the count itself is exact (rate × 120 s).
- **r1600 (600 VUs, `runs/…13-24-03-645Z-read-cold-r1600-v600.json`): green, max 66.8 ms, at most 35 requests in flight.** Server side (`perf-window`, owner, evening; only the Details block was captured, so API CPU / EL lag p99 missing): k6 192 001 vs server 193 602 (0.8%), miss = all, error 0, every miss on the primary (write pool total 10, read pool 0, waiting 0), primary active ≤ 2, Redis 4801 commands/s (≈ 3 × rate), event loop lag max 28.1 ms, no GC > 100 ms, RSS max 206 MiB, no 5xx. With r800: **no knee up to 1600 req/s on the cold path**; climbing further on this laptop would measure k6, not the API. P2.2a closed.

#### Invalid r1600 runs: the load generator exhausted the laptop's memory

| Run | VUs | p99 / max ms | Why invalid |
| --- | --- | --- | --- |
| `r1600` | 320 pre / 3200 max (461 used) | 27.7 / 2245 | 3132 dropped: one 2.2 s stall while k6 allocated VUs |
| `r1600-prealloc` | 3000 | 304.9 / 561 | p99 > 250 ms, 74 connection-level failures (no server 5xx), 226 cache errors (100 ms Redis timeout → replica) |
| `r1600-nosave` (RDB off) | 3000 | 291.9 / 567 | same; rules out BGSAVE (one save in the prealloc window, not aligned with the stalls) |
| `r1600-top` | 3000 | 417.9 / 848 | same, with `top` sampled every second |

Diagnosis (owner's data, assistant's analysis):
1. Slow requests (> 200 ms) came in short bursts every ~23 s (5 per run), almost none between them. Server-side p99 matched k6 (341 ms) → the time was spent inside the server's request handling, not in k6.
2. Not the API process: CPU ≤ 0.39 cores, event loop lag max 62–73 ms, no GC > 100 ms, total GC < 0.5 s per run. Not RDB (`nosave`). During a burst Redis replies exceeded 100 ms (226–839 cache errors) **and** the write pool queued 114 requests — two unrelated services slow at the same instant → a host-wide cause.
3. `top` during the bursts (16 GB laptop): free RAM 66–137 MB, swap-in/out 13 433 / 21 648 pages per second (calm second: 940 / 0), `kernel_task` 255–273% CPU, idle 5–9%. Resident memory: **k6 3.6–3.8 GB**, Docker Desktop VM (observability stack) 7.5 GB, compressor ~7.9 GB.
4. Cause: k6 gives every VU its own copy of `setup()` data (here 4000 cursors), so 3000 VUs ≈ 3.7 GB → memory pressure → swapping stalls every process. The 23 s period fits a k6 (Go) GC cycle touching swapped-out heap — hypothesis, not checked.
5. With 600 VUs the same rate is green (p99 10.1 ms). **Rule for this laptop:** size `PRE_VUS`/`MAX_VUS` as rate × expected latency × 10–20 (1600 req/s × ~5 ms × 20 ≈ 160–600), never thousands; P2.1 used ≤ 160.

Side result: under the bad runs the 100 ms Redis reply timeout fired (up to 839 times per run) and every such request was served from the replica with no 5xx — the fallback works, but the stalls came from the host, so this does not count as validating the timeout under load (P2.2c).

### P2.2b Redis stopped → replica (closed 2026-12-11)

| Rate (req/s) | Achieved | p50 ms | p95 ms | p99 ms | Failed % | Dropped | Cache hit % | API CPU | EL lag p99 (max) | Pool waiting |
|---|---|---|---|---|---|---|---|---|---|---|
| 800 | 799.87 | 0.51 | 0.70 | 1.54 | 0 | 0 | 0 (error 96 800 = all) | 0.25 | 11.0 ms (24.2) | write 0 / read 0 |
| 1600 | 1599.81 | 0.30 | 0.41 | 1.67 | 0 | 0 | 0 (error 193 599 = all) | 0.29 | 11.4 ms (23.8) | write 0 / read 0 |

Owner, 2026-12-11 (`runs/…13-38-54-850Z-read-cached-redis-down-r800.json`, `…13-41-25-241Z-…-r1600.json`; Redis unloaded with `brew services stop`; 300/600 VUs). Valid: every request a cache error, Redis commands/s none, read pool 10 in use, write pool 1, server 5xx 0, server p99 ≤ 5 ms.
- **The replica carries the whole list traffic at 1600 req/s** with p99 1.67 ms — but this is the best case: `read-cached.ts` asks for ONE page (first, limit 20), the same query on a hot buffer cache. Distributed pages on the replica: see the cold-pattern table below.
- **Without Redis the API is faster than with it:** p99 1.67 ms vs 13.73 ms (Redis up, same rate, 13:31) — and equal to P2.1 of 2026-11-23 (1.59 ms, Redis up). So today's tail with Redis up (also ~10–12 ms on the cold path since 10:36, before the memory-pressure runs) comes from the Redis round trips. Hypotheses, not checked: the client change of P4.3 (`timeout` + `rejectInFlight`, per-command timer) or P4.5, or a slow Redis server on this laptop. Check: `redis-cli --latency-history` + `INFO commandstats` during a Redis-up run (server fast → client side → A/B against the pre-P4.3 client).

**Cold pattern on the replica** (`read-cold.ts`, Redis stopped, distributed pages; setup walked 4000 pages through the replica; 300 pre / 600 max VUs):

| Run | Achieved | p50 ms | p95 ms | p99 ms | max ms | Failed % | Dropped | Cache | API CPU | EL lag p99 (max) | Pool waiting |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `…18-31-59-017Z-read-cold-redis-down-r1600` | 1570.16 | 0.34 | 0.49 | 5.79 | 165.1 | 0 | 0 | error 193 600 = all | 0.32 | 11.4 ms (70.3) | write 0 / read 0 |
| `…18-45-59-345Z-read-cold-redis-down-r1600` | 1574.70 | 0.34 | 0.53 | 9.92 | 92.8 | 0 | 0 | error 193 599 = all | 0.32 | 13.8 ms (35.6) | write 0 / read 0 |

Owner, 2026-12-11 evening. Both valid: every request a cache error, Redis commands/s none, read pool total 10 (replica), write pool 1, no 5xx, no GC > 100 ms, k6 vs server counts within 0.8%. ("Achieved" ~2% low: setup counted, as in P2.2a.)
- **The replica carries the cold pattern at 1600 req/s** too: p95 ≤ 0.53 ms, API ≤ 0.34 cores, read pool never waited. P2.2b result: losing Redis does not overload the replica at the highest rate this laptop can generate.
- p95 of the two runs differs by 8% (within the ±10% of P2.2d); p99 does not (5.8 vs 9.9 ms) — the tail varies run to run.
- Cold on the replica has a p99 tail (5.8–9.9 ms) that cached-on-the-replica does not (1.67 ms) → distributed pages cost a tail even without Redis; the Redis tail below is a separate effect.
- Server-side p99 (5.0 ms) is an interpolation inside the first histogram bucket (0–5 ms; corrected 2026-12-11, earlier text said 0–100 ms) and says nothing below 5 ms; use k6 percentiles for sub-5 ms comparisons.

**Redis-latency check, client side only** (`…18-10-49-696Z-read-cached-redis-up-r1600`, Redis up, `read-cached.ts`, 300/600 VUs): achieved 1599.82, p50 0.28, p95 1.64, p99 6.50 ms, max 89.2, hit 100.00% (miss 1), Redis 3266 commands/s, API 0.27 cores, EL lag p99 11.8 ms (max 23.6), no 5xx. Same command as 13:31 (p95 7.53, p99 13.73) — the tail halved within hours with no code change, so part of it is host state (the 13:31 run followed the memory-pressure runs). Still 4× the Redis-down p99 (1.67 ms) at the same rate. Server side of Redis (`--latency-history`, `INFO commandstats`) not captured → client vs Redis server still undecided.

P2.2b closed (owner, 2026-12-11); the Redis-side half of the latency check moves to P2.2c (captured during its Redis-up baseline).

### P2.2c stalled Redis under load (closed 2026-12-11)

`read-cached.ts` at 1600 req/s (300/600 VUs), Redis up, `redis-cli CLIENT PAUSE <ms> ALL` from a second terminal; `read-cached.ts` now also checks that every body is a page of 20 (late replies of timed-out commands are discarded by queue position — a mismatch would serve a wrong reply). Owner, 2026-12-11 evening.

| Run | Pause in the run | p50 | p90 | p95 | p99 | max ms | Failed | Dropped | Body check | Cache error | Hit % | EL lag max | Pool waiting |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `…19-02-57-278Z-read-cached-pause3s-r1600` (90 s) | 3 s, mid-run | 0.28 | 1.12 | 4.15 | 101.27 | 150.0 | 0 | 0 | 144 001 / 0 fails | 5 660 (≈ 3.5 s × 1600) | 96.11 | 26.7 ms | write 0 / read 0 |
| `…19-06-17-346Z-read-cached-pause30s-r1600` (2 min) | 30 s, but only the **last ~24 s** overlapped the run | 0.31 | 101.05 | 101.54 | 102.11 | 128.6 | 0 | 0 | 192 001 / 0 fails | **38 618** (raw counters; perf-window: 21 551) | — | 64.1 ms | write 0 / read 0 |
| `…19-45-24-721Z-read-cached-pause30s-mid-r1600` (2 min) | 30 s, fully inside (≈ 19:44:10–19:44:40 UTC, from raw counters) | 0.43 | 101.12 | 101.64 | 102.63 | 161.7 | 0 | 0 | 192 001 / 0 fails | 47 906 in the pause + 146 at run start (raw) | 71.38 | 35.4 ms | write 0 / read 0 |

- **Every request during the stall cost one timeout and succeeded:** ~101 ms (k6 p99 101–102 ms, max ≤ 150 ms), 200 from the replica, correct body; read pool 10, never waited; no 5xx. Up to ~24 s of stall at 1600 req/s: 38.6k requests, no growth in latency or concurrency (vus_max 300).
- **No reply mix-up:** 336 002 bodies checked, 0 wrong, including the requests after the 3 s pause (positional discard in node-redis holds under load).
- **No reconnect, no new list version:** misses 2 per run (one key, TTL expiry). `pingInterval` (30 s) only emits `error` on a failed `PING` (`@redis/client` `index.js:739-750`), it does not reconnect.
- **Recovery under load after a long stall NOT measured in this run** (measured in the mid-run re-run below): the 30 s pause started ~60 s late (terminal B started late) and outlasted k6, so the backlog (38.6k queued `GET`s, their discarded replies) drained without load. The 3 s run recovered at once (hits resumed, max 150 ms).
- **`perf-window` limitation found:** 15 s scrapes + `increase()` extrapolation at the window edges under-counted an event at the end of the window by 44% (21 551 vs 38 618 from raw counter samples, `query_range` step 15s). For edge events use raw counter deltas.
- `commandstats` snapshot of the 30 s run (345 386 `GET`) was taken after k6 ended: ≈ 96 s × 3200 + 38.6k executed after the pause — consistent.
- `CacheErrors` (`for: 5m`) cannot see a ≤ 30 s stall — by design of the rule; no other alert covers a short Redis stall.

**Redis-side latency (moved from P2.2b), `redis-cli --latency-history -i 5`, before the 30 s pause:** avg 0.18–0.29 ms, **max 4–29 ms in every 5 s window**; server `GET` execution 1.32–1.42 µs (`commandstats`); one slowlog entry, a `GET` of 16.76 ms. A separate client sees multi-ms spikes → the Redis-up tail (p99 6.5 ms) is at least partly Redis process/host scheduling, not the node-redis client (hypothesis: no p99 from `--latency-history`, only max/avg). Spikes ≤ 29 ms stay below the 100 ms timeout: 0 false timeouts in 193 598 requests at 1600 req/s (`…18-10-49-696Z-read-cached-redis-up-r1600`).

**30 s pause mid-run (`…19-45-24-721Z`, owner):** `CONFIG RESETSTAT` before k6, pause fired 45 s into the run; raw `cache_requests_total` samples (15 s scrapes) + `INFO commandstats` after the run (`GET` 335 953, `SET` 184).

- **Every stalled request paid exactly one timeout.** A normal list request sends 2 `GET`s (version, page); a stalled one times out on the version `GET` and never sends the page `GET`. 2 × 192 001 − 335 953 = **48 049** stalled requests (≈ 30.0 s × 1600) — matches the raw `error` delta (47 906 in the pause + 146 at run start = 48 052). The timed-out `GET`s were still executed by Redis after the pause (they are in `commandstats`).
- **No second wave of timeouts after the pause:** `error` stops growing in the scrape after the pause and the pause total (47 906) is ≤ 30 s × 1600; hits resume in the same scrape interval (16 425 hits ≈ 10.3 s → from ≈ 19:44:40). k6 max 161.7 ms (prediction < 250 ms held); concurrency peaked at 166 VUs ≈ 1600 × 0.101 s (Little's law), never near the 300 pre-allocated.
- **No reconnect:** `SET` 184 = misses 183 + 1 (page fills only); a `ready` would add a version `SET` (P4.5) → no new list version. API logs not checked.
- **Prediction "misses ≤ 2" was wrong: 183 misses on the one key, all in the scrape interval right after the pause.** The page key (TTL 60–75 s, last filled ≈ 19:43:3x) expired during the pause. After unpause every request arriving before the first refill `SET` landed missed: 183 / 1600 ≈ 114 ms. Hypothesis (not measured separately): that window is the drain of ~48k queued `GET`s on the one connection — Redis executes them (~1.35 µs each ≈ 65 ms) and node-redis reads and discards their replies by position before the new commands' replies arrive. All 183 misses read the **primary** (P3.6); absorbed (write pool never waited, primary `active` max 2 at 15 s resolution). The max 161.7 ms is probably one of them (not proven).
  - Bound: one miss per request, so the burst ≤ rate × drain window, regardless of how many keys expired during the stall — far below the 48k requests the stall itself sent to the replica. Not a reason to build stampede protection (P4.2 decision stands), but it is the "miss burst on the primary" P3 listed as unmeasured: 183 reads in ~0.1 s at 1600 req/s.
- **146 cache errors in the first ~10 s of the run, before the pause** (≈ 90 ms of traffic timing out at once): unexplained. Hypothesis: one Redis-side or host stall > 100 ms at run start (cf. latency-history max 29 ms, slowlog 15.2 ms in this run). The 3 s run's 5 660 may include a similar burst.
- Event loop lag max 35.4 ms with the same error-log rate as the late-pause run (64.1 ms) → the "error-log flood" hypothesis for the 64 ms is weakened; cause still unknown.
- `perf-window` server p99 244.8 ms is a bucket artefact (interpolated between the 0.1 and 0.25 s buckets while ~25% of requests sit at ~101 ms); k6 p99 102.6 ms is the number to use.

P2.2c verdict (100 ms reply timeout under load, P4 open item 3): a stalled Redis at 1600 req/s costs each request one ~101 ms timeout and a replica read, with 0 errors, 0 wrong bodies, no reconnect, no concurrency growth, and recovery is immediate (no second timeout wave; one burst of ~180 refills on the primary if a key expired during the stall). Not covered: Redis p99 itself (only max/avg), a stall of writes (head-of-line, P4.3), the limiter under load, alerting on stalls < 5 min.

### P2.2d repeatability (closed 2026-12-11)

Plan (2026-12-11): 3 runs at 1600 req/s per condition, same parameters as the reference run; criterion p95 within ±10% of the median of the three (per `current-phase.md`). No knee was found, so "near the knee" = the highest rate (1600).

| Condition | Script | VUs (pre/max) | Reference runs | New runs |
| --- | --- | --- | --- | --- |
| a: cold on the primary, Redis up | `read-cold.ts`, `COLD_CURSOR_PAGES=4000` | 600/600 | `…13-24-03-645Z-read-cold-r1600-v600` | 2 |
| b-cold: distributed pages on the replica, Redis stopped | `read-cold.ts`, `COLD_CURSOR_PAGES=4000` | 300/600 | `…18-31-59-017Z`, `…18-45-59-345Z` | 1 |
| b-cached: one page on the replica, Redis stopped | `read-cached.ts` | 300/600 | `…13-41-25-241Z-read-cached-redis-down-r1600` | 2 |

Caveats known before the runs: p95 of b is sub-millisecond (0.41–0.53 ms), so ±10% is ±0.05 ms; Redis-up tail already moved within hours with no code change (cached p95 7.53 → 1.64 ms, P2.2b) — a failed criterion for a would itself be the finding (host state, not the API).

Results (owner, 2026-12-11 19:55–20:10 UTC; server side from `perf-window`, all runs: 0 failed, 0 5xx, pools never waited; Redis was stopped for b with `brew services stop`, cache `error` = all requests, Redis commands/s none):

| Condition | Run | p50 | p95 | p99 | max ms | Dropped | API CPU | EL lag max | Validity |
|---|---|---|---|---|---|---|---|---|---|
| a | `…13-24-03-645Z-read-cold-r1600-v600` (ref) | 0.62 | 4.28 | 10.14 | 66.8 | 0 | — | 28.1 | valid |
| a | `…19-57-46-910Z-read-cold-p22d-a2-r1600` | 0.72 | 4.77 | 15.09 | 162.2 | 0 | 0.36 | 51.5 | valid (hit 0, miss = all on the primary) |
| a | `…20-01-23-625Z-read-cold-p22d-a3-r1600` | 0.72 | 4.75 | 13.51 | 114.2 | 0 | 0.36 | 38.3 | valid |
| b-cold | `…18-31-59-017Z-read-cold-redis-down-r1600` (ref) | 0.34 | 0.49 | 5.79 | 165.1 | 0 | 0.32 | 70.3 | valid |
| b-cold | `…18-45-59-345Z-read-cold-redis-down-r1600` (ref) | 0.34 | 0.53 | 9.92 | 92.8 | 0 | 0.32 | 35.6 | valid |
| b-cold | `…20-05-06-225Z-read-cold-p22d-bcold3-r1600` | 0.34 | 0.48 | 4.97 | 202.6 | **16** | 0.32 | **156.6** | **invalid by the run rule** (`dropped_iterations` > 0) |
| b-cold | `…20-17-23-536Z-read-cold-p22d-bcold4-r1600` (re-run of bcold3) | 0.34 | 0.56 | 9.95 | 118.6 | 0 | 0.33 | 85.6 | valid (vus_max 300) |
| b-cached | `…13-41-25-241Z-read-cached-redis-down-r1600` (ref) | 0.30 | 0.41 | 1.67 | — | 0 | 0.29 | 23.8 | valid |
| b-cached | `…20-07-36-825Z-read-cached-p22d-bcached2-r1600` | 0.30 | 0.40 | 1.77 | 41.4 | 0 | 0.28 | 35.1 | valid |
| b-cached | `…20-10-07-248Z-read-cached-p22d-bcached3-r1600` | 0.30 | 0.41 | 2.50 | 102.2 | 0 | 0.29 | 30.7 | valid |

p95 vs the median of three:

| Condition | p95 runs | median | spread | ±10%? |
|---|---|---|---|---|
| a | 4.28 / 4.77 / 4.75 | 4.75 | −9.9% … +0.4% | yes, at the edge (the 13:24 run is the outlier; the two evening runs differ by 0.4%) |
| b-cold | 0.49 / 0.53 / 0.56 (valid runs; invalid bcold3: 0.48) | 0.53 | −7.5% … +5.7% | yes |
| b-cached | 0.41 / 0.40 / 0.41 | 0.41 | −2.4% … 0 | yes |

- **p95 is repeatable within ±10% in all three conditions.** The prediction "a fails" was wrong, by 0.1%: the afternoon reference run is 10% faster than the two evening runs, which agree with each other to 0.4% → the variance is between sessions (host state), not between runs.
- **p99 is not repeatable:** a 10.1–15.1 ms, b-cold 5.8–10.0 ms (×1.7), b-cached 1.7–2.5 ms. Report p99 as a range, never as one number; max is noise (41–203 ms).
- **bcold3 dropped 16 iterations** (0.008%) during one server-side stall: event loop lag max 156.6 ms (no GC > 100 ms), k6 max 202.6 ms → in-flight requests reached ~1600 × 0.2 s ≈ 320 > 300 pre-allocated VUs → k6 had to initialise VUs mid-run (vus_max 315; each new VU copies the 4000-cursor `setup()` data) and dropped iterations meanwhile. Cause of the 157 ms event-loop stall unknown (hypotheses: error-log flood — every request logs "Movies cache read failed" while Redis is down — or host scheduling; the b-cold runs have the largest EL lag max of all: 70, 36, 157, 86 ms). b-cached logs the same error per request with EL lag max 24–35 ms, so the log flood alone does not explain it; what b-cold adds on the server is distributed pages with limit 10–59 (larger JSON bodies, more replica reads off different index ranges) — hypothesis, not checked. Re-run `bcold4` (same parameters) was valid: re-run once, not repeated until clean.

**P2.2d closed (2026-12-11):** p95 repeatable within ±10% for a, b-cold and b-cached at 1600 req/s; p99 varies ×1.5–1.7 between runs; between-session drift (~10% on a) is of the same order as the criterion.
- Pattern across conditions stays: replica without Redis is ~10× faster at p95 than cold-on-primary with Redis (0.4–0.5 vs 4.8 ms). Hypothesis (not isolated): the difference is the 3 Redis round trips per cold request (version `GET`, page `GET`, `SET`), not primary vs replica — both PG reads are an index range scan on a hot buffer cache.

### P2.1 cached, re-run with server side (2026-12-11)

Runs labelled `redis-down-r800`/`-r1600` were meant for P2.2b, but Redis was **up** (launchd restarts a stopped Homebrew Redis in ~10 s): cache hit 99.99–100%, Redis 1581 / 3201 commands/s. Invalid for P2.2b; valid as cached reads with server-side numbers (300 pre / 600 max VUs).

| Rate (req/s) | Achieved | p50 ms | p95 ms | p99 ms | Failed % | Dropped | Cache hit % | API CPU | EL lag p99 (max) | Pool waiting |
|---|---|---|---|---|---|---|---|---|---|---|
| 800 | 799.88 | 0.45 | 6.09 | 10.63 | 0 | 0 | 100.00 | 0.24 | 11.2 ms (22.3) | write 0 / read 0 |
| 1600 | 1599.88 | 0.33 | 7.53 | 13.73 | 0 | 0 | 99.99 | 0.28 | 11.2 ms (21.8) | write 0 / read 0 |

k6 vs server counts within 0.8%; RSS ~205 MiB, heap ≤ 62 MiB. p95/p99 are 5–8× higher than in P2.1 (2026-11-23: p99 1.78 / 1.59 ms) at the same rates — the laptop's state differs (Docker VM, compressor); hypothesis, not investigated. Cold (P2.2a) and cached paths now cost about the same at 1600 req/s on this machine.

### Findings

- Cached path: no knee up to 1600 req/s (all thresholds green, `vus_max` ≤ 160). Higher rates (3200+), P2.2 cold and P2.3–P2.8 **deferred by the owner (2026-11-23)** in favour of P5.
- Surprise: latency **falls** as the rate rises (p50 1.33 → 0.31 ms). Hypotheses, not verified: macOS CPU power management (idle cores clock down / wake-up cost at low rates) and the Node event loop sleeping between sparse requests. Consequence: compare only runs at the same rate on this laptop.
- `max` grows with rate (36 → 80 ms) while p99 is flat. Hypotheses: GC pauses, or the ~60 s TTL expiry of the single cache key (concurrent misses). Check: `cache_requests_total{result="miss"}` steps over the run window.

## P2.8 report (2026-12-11)

Scope (owner decisions 2026-12-11): done P2.0, P2.1, P2.2a–d; P2.5 = P4.1 (`docs/progress/redis.md`); **skipped** P2.3 mixed read/write (invalidation under load already measured in P4.1; write throughput has no open question) and P2.4 `PG_POOL_MAX` 2/10/50 (the pool never queued in a valid run); **deferred** P2.6 spike, P2.7 soak (on this laptop they would measure host state). All numbers: one 16 GB laptop running k6, API, PostgreSQL primary + replica, Redis and the observability stack — relative, not per-pod capacity.

### Baseline at 1600 req/s (`GET /v1/movies`, highest rate generated; all valid runs green: 0 failed, 0 5xx, 0 dropped)

| Path | Condition | Runs | p50 ms | p95 ms (median, range) | p99 ms (range) | API CPU (cores) |
|---|---|---|---|---|---|---|
| cached hit | Redis up | P2.1 (Nov) + 2 runs Dec 11 | 0.28–0.33 | 0.47 (Nov) · 1.64–7.53 (Dec 11) | 1.59 (Nov) · 6.5–13.7 (Dec 11) | 0.27–0.28 |
| cold miss → primary (+ `SET`) | Redis up (P2.2a) | 3 | 0.62–0.72 | **4.75** (4.28–4.77) | 10.1–15.1 | 0.36 |
| list on the replica, one page | Redis stopped (P2.2b) | 3 | 0.30 | **0.41** (0.40–0.41) | 1.7–2.5 | 0.29 |
| list on the replica, distributed pages | Redis stopped (P2.2b) | 3 | 0.34 | **0.53** (0.49–0.56) | 5.8–10.0 | 0.32–0.33 |
| stalled Redis (`CLIENT PAUSE ALL`) | Redis paused 3–30 s (P2.2c) | 3 | 0.28–0.43 | — (depends on the stall's share) | each stalled request ~101 ms, max ≤ 162 ms | 0.29 (30 s mid-run) |

**Throughput and saturation.** No knee on any path up to 1600 req/s. The saturation point was **not found**: at 1600 the API used ≤ 0.37 cores, event loop lag p99 11–13 ms, both PG pools (10 each) never waited, primary `active` ≤ 4, no GC pause > 100 ms, RSS ≤ 226 MiB. Above 1600 the load generator on the same laptop becomes the measured system (P2.2a: 3000 VUs swapped the host), so the bottleneck at this rate is the test rig, not the API.

**Capacity estimate (hypothesis, extrapolated, not measured):** ≤ 0.37 cores at 1600 req/s → roughly 4000 list req/s per core for one API process if CPU stayed linear. Untested limits that would likely come first: the event loop (single thread), one Redis connection per process (head-of-line, P4.3), PG pool of 10 at higher miss rates. By the same extrapolation the kind pod's 100m CPU request (P9.5) ≈ 400 req/s before the HPA's 50% target — a guess, to be measured on separate hosts.

### Findings

1. **Losing Redis is not a capacity event at this scale:** the replica carries the whole list traffic at 1600 req/s, and without Redis the API is *faster* (p95 0.4–0.5 vs 4.8 ms cold / up to 7.5 ms cached). Hypothesis: the cost is the Redis round trips (2–3 per request), not PostgreSQL.
2. **A stalled Redis costs one bounded timeout per request:** ~101 ms + replica read, 0 errors, 0 wrong bodies (528k checked), no reconnect, no second timeout wave after a 30 s stall. A key that expires during the stall gets ~180 concurrent refills from the primary in ~0.1 s (bounded by rate × drain window).
3. **Cold misses on the primary are cheap:** 1600 req/s of distinct pages, primary `active` ≤ 4, pools never waited — PgBouncer and pool tuning have no evidence here (P2.4 skipped for that reason).
4. **Repeatability:** p95 within ±10% across 3 runs per condition; p99 varies ×1.5–1.7; between sessions the same command drifts ~10% (cold) to ×4.6 (cached p95, 13:31 vs 18:10). Compare only runs of the same session; report p99 as a range.
5. **Latency falls as the rate rises** (P2.1: p50 1.33 → 0.31 ms from 100 to 1600 req/s) — hypothesis: CPU power management / event loop idle wake-ups. Compare only equal rates.
6. **Load-generator rules for this laptop:** VUs = rate × expected latency × 10–20 (600 for 1600 req/s), never thousands (k6 copies `setup()` data per VU: 3000 VUs = 3.7 GB → swap → fake host-wide stalls). A run with dropped iterations is invalid — re-run once, don't repeat until clean.

### Measurement lessons

- `perf-window` under-counts events at the window edges (`increase()` extrapolation, 15 s scrapes): use raw counter deltas (`query_range`) for edge events.
- Server-side latency histogram (`metrics.ts:510`) has buckets 5/10/25/50/100/250 ms …: server p99 below 5 ms is not resolvable (shows ≈ 5.0 ms), and inside a wide bucket it is interpolated (244.8 ms reported where k6 saw 102.6 ms in P2.2c). Use k6 percentiles for sub-5 ms comparisons.
- `commandstats` deltas (`CONFIG RESETSTAT` before a run) give exact per-request Redis command counts — they proved "one timeout per stalled request" (P2.2c).

### Alert thresholds vs the baseline (review; no change made)

| Rule | Threshold | Baseline | Assessment |
|---|---|---|---|
| `movies_list_latency` SLO (`slo.rules.yml`) | 99% ≤ 250 ms / 30 d | 100.000% ≤ 250 ms in every valid run, incl. a 30 s Redis stall | Keep. It detects "broken", not regressions: a 10× p99 regression (1.6 → 16 ms) burns nothing. A regression alert from laptop numbers would be noise (finding 4). |
| `HighLatencyP99` | p99 > 500 ms for 10 m | p99 ≤ 15 ms (k6) | Keep; ~30× headroom. |
| `movies_list_availability` SLO | 99.5% non-5xx | 0 5xx in all valid runs, incl. Redis down/stalled | Keep. |
| `CacheErrors` | any error for 5 m | a ≤ 30 s stall = one step of errors; Redis down = 100% errors | Blind to stalls < 5 min by design; each costs ≤ 100 ms per request inside the SLO → acceptable for a warning. Option (not done): an error-*ratio* alert with a shorter `for`. |
| `PgPoolWaiting` | waiting > 0 for 2 m | 0 in every valid run; 114 waiting only during host swap stalls (invalid runs) | Keep; would not fire on seconds-long host stalls. |

The SLO header's "targets are initial guesses; revisit them with P2 baseline numbers" is answered: no change — the baseline gives no reason to tighten (laptop drift is of the order of the effect) or to loosen (no valid run came near 250 ms).

### Open at closure

1. Machine info in "Results" not filled (CPU model, `PG_POOL_MAX` confirmation).
2. Event-loop stalls of 36–157 ms in the b-cold runs (none > 35 ms in b-cached): cause unknown.
3. 146 Redis timeouts at the start of one P2.2c run (before the pause): unexplained.
4. Redis-side p99 (only max/avg from `--latency-history`); Redis-up tail ×4 between sessions unexplained (host state hypothesis).
5. Saturation point and per-pod capacity: not measurable on one laptop (needs separate load-generator host).
6. Skipped/deferred: P2.3, P2.4, P2.6, P2.7; k6 → Prometheus remote write not done (owner, 2026-11-22).
