# Redis (P4) — progress and findings

_Technical source of truth for phase P4 (plan and step checklist: `docs/learning/current-phase.md`). Code is the authority on what is implemented._

## P4.0 — recon (owner run 2026-12-11, `scripts/p4-redis-recon.sh`, output `docs/perf/runs/p4-0-redis-recon.txt`)

Redis 8.10.3, Homebrew, standalone, `bind 127.0.0.1 ::1`, config `/opt/homebrew/etc/redis.conf`; restarted ~72 min before the run, no app traffic since (1 key in db 0).

| question | hypothesis | observed |
| --- | --- | --- |
| memory limit / eviction | `maxmemory 0`, `noeviction` | ✔ `maxmemory 0`, `noeviction`, `evicted_keys 0`; dataset 1.16 MB (fragmentation 3.63 is the RSS baseline of an almost empty instance, not a problem) |
| persistence | RDB default rules, AOF off | ✔ `save 3600 1 300 100 60 10000`, `appendonly no`, last bgsave ok |
| replication | master, 0 replicas | ✔ |
| keys | version key without TTL, pages ≤ 75 s, `rl:{…}` only after billable calls | ◐ only `movies:list:version` (TTL -1, 80 B); no pages / buckets — no traffic since the restart |
| clients | API + worker + redis_exporter | ◐ 4 × `node-redis` + 1 without lib-name (most likely the script's own `redis-cli`); redis_exporter connects per scrape (255 connections in 4348 s ≈ one per 15–17 s), so it is not in the list. Which processes hold the 4 node-redis connections: not identified (API + worker = 2; the other 2 — kind pods or the unidentified pre-P3.5 process, see P3 open item 2) |
| debug | — | `enable-debug-command no` → `DEBUG SLEEP` unavailable; P4.3 uses `CLIENT PAUSE` |
| latency tooling | — | `latency-monitor-threshold 0` (off), `slowlog-log-slower-than` 10 ms, slowlog empty |

Consequences for the next steps:

1. **P4.4 — what memory pressure does to the limiter depends on the policy, and the local default is the safe one.** With `noeviction`, at `maxmemory` writes fail with `OOM` → the limiter's Lua `HSET` errors → 503 `RATE_LIMIT_UNAVAILABLE` (fail-closed holds), cache `SET`s fail (logged, served from PG). With `volatile-lru` (ElastiCache's default) the TTL'd buckets are eviction candidates → a missing bucket = a full bucket → **limiter silently bypassed**; the version key (no TTL) is never evicted. With `allkeys-*` the version key can be evicted too (→ new version on first read → full miss storm). To be shown by the P4.4 drill, not assumed.
2. **P4.5 — RDB restore can bring back an old version key (hypothesis).** A snapshot holds version V1 and its pages; a write bumps to V2 (outbox done); Redis crashes before the next snapshot (rules: ≥ 1 change in 1 h / 100 in 5 min / 10 000 in 1 min) and restarts with V1 + V1 pages whose absolute expiry has not passed → **pre-write list served for up to the page TTL, and no invalidation is coming** (the outbox row is already processed). A clean shutdown saves first (no loss); a crash (`kill -9`) does not. Bounded by TTL (≤ 75 s), but it is stale data after a successful write.
3. **P4.1 needs a warm instance:** pages and limiter buckets only exist under traffic; the census/sampling has to be re-run during or right after the k6 run to get page size and orphan counts.

## P4.1 — version-bump miss storm (owner runs 2026-12-11, `load/k6/version-bump.ts`)

Runs (3 min each, 400 req/s over 5 hot first pages = 80 req/s per key; summaries `docs/perf/runs/2026-12-11T09-07-35-779Z-version-bump-base400.json`, `…T09-12-06-220Z-version-bump-b400.json`; Redis census right after b400: `docs/perf/runs/p4-1-redis-after-b400.txt`):

| run | writes | list misses (Prometheus `increase[3m]`) | hits | med / p95 / p99 / max ms |
| --- | --- | --- | --- | --- |
| base400 (no writer) | 0 | 10.9 (TTL expiries: 5 keys × ~2 in 3 min) | — | 0.62 / 2.08 / 5.74 / 81 |
| b400 (PATCH every 10 s) | 18 (outbox processed 17.3) | **193.1** | 71 688 (99.73%) | 0.61 / 2.34 / 9.44 / 380 |
| b400, `post` window (2 s after each PATCH) | | | | 0.59 / 2.16 / **7.06** / 41 |
| b400, `steady` window | | | | 0.61 / 2.38 / **10.15** / 380 |

Accounting: 18 writes × 2 bumps (request + outbox worker) = 36 versions × 5 keys = **180** first misses; observed 193 → **13 duplicates ≈ 0.07 extra PG queries per key per version** (prediction: 0.25). The census shows some versions with only 4 or 2 cached pages (the request's version can be replaced by the outbox's before every key is read), so 180 is an upper bound of the first misses and 0.07 a lower bound of the duplicate rate — same order either way.

Findings:

1. **No stampede at this scale.** Duplicate rate ≈ per-key rate × miss window → 0.07 / 80 req/s ≈ **0.9 ms** from miss to `SET` (warm keyset query on the primary). It becomes ≥ 1 extra query per version only at ~1 100 req/s per key with this query, or with a slow PG (each 100 ms of PG latency at 80 req/s per key = 8 duplicates per key per version). The risk lives in PG latency under load, not in the cache design.
2. **The bump window is not where latency goes:** `post` p99 7.06 ms < `steady` 10.15 ms. The worse tail of b400 vs base (p99 9.4 vs 5.7, max 380 vs 81) sits in the steady window; one 380 ms stall also caused **109 dropped iterations (0.15%) → b400 formally invalid** (VUs pile up during the stall). Cause unknown (hypotheses: GC pause in the API, macOS scheduling; Redis slowlog had one `GET` of 12 ms during the run). Not attributable to the bumps.
3. **The real cost of a write is 2 versions, not 1:** the outbox's backstop bump doubles the misses (180 instead of 90) even when the immediate bump succeeded. Cheap at this rate; it is the price of at-least-once invalidation.
4. **Orphaned pages:** ≈ 2.1 KB each, 10 versions × ≤ 5 pages alive at once (TTL 4–40 s left) → memory ≈ writes/s × 2 × hot keys × 2 KB × ~67 s ≈ 134 KB at 0.1 writes/s. Linear in write rate × hot keys; irrelevant here, a `maxmemory` input for P4.4.

## P4.3 — slow Redis (owner runs 2026-12-11, `scripts/p4-redis-pause-drill.sh`, outputs `docs/perf/runs/p4-3-pause-all.txt`, `p4-3-pause-write.txt`)

Mechanism found before the drill: node-redis 6.4.0 `commandOptions.timeout` applies only while a command waits to be **sent** (`commands-queue.d.ts`); after it is written there is no timer unless `rejectInFlight: true` (`@experimental`). With `disableOfflineQueue` and a live socket every command is written at once → the `timeout: 1000` in `redis.ts` never fires against a slow server. Redis **down** (socket closed) is handled (instant error → PG); Redis **unresponsive** is not.

`CLIENT PAUSE 3000`, 4 sequential list readers, probes started ~230 ms into the pause. Probe durations are taken from the run's printf errors (decimal-comma locale; script fixed with `LC_ALL=C` afterwards); "ends vs pause end" computed by the script.

| request | ALL | WRITE | prediction |
| --- | --- | --- | --- |
| list GET started during the pause | 4/4 × **3 061 ms**, 200, from cache | ~1 ms **until the PATCH**, then the next GET of all 4 readers × **2 785 ms** (raw timings; corrected 2026-12-11 — first read as "one miss") | ALL ✔; WRITE ✘ — reads were blocked too, see finding 5 |
| `GET /v1/movies/:id` (control, no Redis) | 3.7 ms | 2.0 ms | ✔ |
| `PATCH` | **2 807 ms**, 200 (ends +49 ms after the pause) | **2 786 ms**, 200 | ✔ committed at once, held by the invalidation `SET` |
| `POST /v1/rag/answer` | **3 770 ms**, **200** (pause + ~1 s pipeline) | **2 846 ms**, 200 | ✔ limiter's `EVALSHA` waits; **no 503** — fail-closed needs an error, a stall passes |
| `/readyz` | 805 ms, 200, `redis: down` | 1.4 ms, 200, `redis: up` (`PING` is not a write) | ✔ own timeout in `health.ts` |
| `cache_requests_total{result="error"}` | +0 | +0 | ✔ |

Findings:

1. **A slow Redis is a latency outage of every Redis-touching path, invisible to error metrics:** list reads, writes (after the commit!), billable endpoints all wait for Redis; `error` +0 → `CacheErrors` does not fire, only latency alerts would. Nothing falls back to PostgreSQL.
2. **The fail-closed limiter fails open-in-time:** under a stall the request is held and then allowed — the 503 path exists only for errors.
3. **Writes:** the client waits ~pause after its row is committed; a client timeout shorter than the stall sees an error for a write that succeeded (retry → second write; PATCH with `If-Match` would get 412, without it a duplicate version bump).
4. Readers were sequential, so only 4 list requests overlapped the pause; at the P2.1 rate (400 req/s) a 3 s stall holds ~1 200 requests in flight in the API (and in Envoy on kind) — not measured.
5. **Head-of-line blocking on the single connection (WRITE mode).** Raw timings (`$TMPDIR/p4-3.*/timed` of the run): reads stayed at ~1 ms until the PATCH's invalidation `SET` (the first write) reached the paused server at t≈1.24 s; from then the next `GET` of every reader waited 2 785 ms. Redis executes one client's commands in order: a blocked write parks the whole connection, and the API multiplexes cache reads, invalidations and the limiter over **one** node-redis connection. A write-only stall is therefore a full stall for the API. Relevance: `CLIENT PAUSE WRITE` is what Redis itself does during a manual failover (`FAILOVER`, Sentinel/cluster switchover) → P4.6.

### P4.3 fix — reply timeout (owner chose A, 2026-12-11)

`src/infrastructure/redis.ts`: `commandOptions { timeout: 100, rejectInFlight: true }` (was `timeout: 1000` only). `src/infrastructure/redis.test.ts`: options pinned + a stalling fake RESP server → `GET` rejects with `TimeoutReadError` within 90–1000 ms and the connection stays open (passed, owner). node-redis 6.4 error classes do not set `name` (`"Error"`): match with `instanceof`.

Re-run (owner, outputs `docs/perf/runs/p4-3-pause-all-after.txt`, `p4-3-pause-write-after.txt`), same drill:

| request | ALL before → after | WRITE before → after |
| --- | --- | --- |
| list GET during the pause | 3 061 → **103 ms med / 124 max**, 82 requests (was 4), cache `error` +84 | 2 785 → **103 ms** (after the PATCH; ~1 ms before it), 114 requests, `error` +76 |
| `PATCH` | 2 807 → **117 ms** | 2 786 → **107 ms** |
| `POST /v1/rag/answer` | 3 770 ms 200 → **111 ms 503** `RATE_LIMIT_UNAVAILABLE` | 2 846 ms 200 → **101 ms 503** |
| `GET /v1/movies/:id` | 3.7 → 31 ms | 2.0 → 3.0 ms |
| `/readyz` | 805 → 111 ms, 200, `redis: down` | 1.4 → 1.1 ms, 200, `redis: up` |

All predictions of the fix held. Observations:

- **Every stalled-Redis cost is now bounded by one timeout** (list = version `GET` times out → cache skipped → replica read, ~3 ms). Throughput during the stall: 82–114 list requests instead of 4 (sequential readers).
- **Fail-closed is real now:** the limiter answers 503 in ~100 ms instead of letting the request through after the stall.
- **Head-of-line still applies:** after the PATCH every command on the connection waits behind the parked write and times out — the fix bounds the wait, it does not isolate reads from writes. Isolation would need separate connections (cache reads vs writes/limiter) — not done; decide with P4.6 (failover pauses writes).
- **Timed-out commands still run on the server when the pause ends** (the PATCH's version `SET`, the limiter's `EVALSHA` spending a token): harmless by design here.
- **New visibility:** a stall now shows up as `cache_requests_total{result="error"}` and `rate_limit_decisions_total` 503s → the existing `CacheErrors` / `RateLimiterUnavailable` alerts can see it (not drilled).
- Circuit breaker not added: each request pays ≤ 100 ms and the API stayed healthy; the server-side backlog of timed-out commands during a long stall was not measured (measured under load in P2.2c, below).

### Reply timeout under load (P2.2c, 2026-12-11; numbers in `docs/perf/baseline.md` → P2.2c)

`read-cached.ts` at 1600 req/s + `CLIENT PAUSE ALL` 3 s / ~24 s / 30 s:

- **The timeout holds under load:** every stalled request paid exactly one ~101 ms timeout (version `GET`) + a replica read, 200, correct body (528k bodies checked over the three runs); concurrency stayed at rate × 0.101 s; 0 false timeouts with Redis up (Redis-side spikes max 4–29 ms per 5 s window).
- **Positional discard works:** timed-out commands stay in the node-redis queue and their late replies are dropped by position (`#rejectInFlight`, `@redis/client` 6.4 `commands-queue.js`); Redis still executes them after the pause (~48k `GET`s for a 30 s stall). No reply mix-up, no second wave of timeouts after the pause.
- **No reconnect:** a failed `PING` (`pingInterval` 30 s) only emits `error` (`index.js:739-750`) → no new list version after a stall.
- **Refill burst:** a key that expires during the stall misses for every request until its refill `SET` lands behind the drain — 183 primary reads in ~114 ms on one key at 1600 req/s. Bounded by rate × drain window (one miss per request), not by the number of keys.
- **No alert for short stalls:** `CacheErrors` has `for: 5m`; a ≤ 30 s stall is visible only as a `cache_requests_total{result="error"}` step.

## P4.4 — memory pressure vs cache and limiter (owner runs 2026-12-11, `scripts/p4-redis-eviction-drill.sh`, outputs `docs/perf/runs/p4-4-volatile-lru.txt`, `p4-4-noeviction.txt`)

Per run: 8 of 10 per-IP `rag_answer` tokens spent (Remaining 2; buckets: per-IP key `rl:{rag_answer}:ip:::ffff:127.0.0.1` 110 B, TTL 48 s; global 86 B, TTL 8 s), one list page cached, then `maxmemory = used_memory + 1 MB` and TTL'd filler keys (10 KB, db 15). Both runs restored `maxmemory 0` / `noeviction` (trap).

| | `volatile-lru` | `noeviction` | prediction |
| --- | --- | --- | --- |
| filler | 3.5 MB written, **275 keys evicted** | stopped at 1 MB: `OOM command not allowed` | ✔ |
| app keys after | **buckets 2 → 0, page 1 → 0**, version key kept | all kept | ✔ |
| `POST /v1/rag/answer` | **200, `RateLimit-Remaining 9`** (was 2) | **503 `RATE_LIMIT_UNAVAILABLE`** | ✔ |
| list GET × 2 | miss (page evicted) → refilled → hit, 200 | hit × 2 (page still cached), 200 | ✔ / pass-through of an **uncached** page not exercised |

Findings:

1. **Any eviction policy that may evict TTL'd keys silently resets the rate limiter.** Both the per-IP and the global bucket were evicted within ~90 ms of filling; the next request saw a full bucket (Remaining 9). The limiter's "missing key = full bucket" rule (needed so idle buckets can expire) turns eviction into fail-open — no error, no metric (`rate_limit_decisions_total` counts it as `allowed`). Same for `volatile-ttl` / `volatile-random` and `allkeys-*`.
2. **`noeviction` keeps fail-closed:** the limiter's script writes → OOM error → 503 within one request. The price at maxmemory: billable endpoints are down (by design), and cache page `SET`s fail — only logged (`Movies cache write failed`), not in `cache_requests_total` — so every uncached page goes to the primary while cached pages keep serving until their TTL (predicted, not shown: the drill's page was cached).
3. **The version key survives `volatile-*`** (no TTL); under `allkeys-*` it could be evicted → new version → full miss storm (not run; `MODE=allkeys-lru` available).
4. Locally `maxmemory 0` = the OS is the limit; the risk is real where `maxmemory` is set (managed Redis — ElastiCache's default policy is `volatile-lru`, P11.7 chose ElastiCache).

Options (owner decision pending):

| | how | limiter | cache |
| --- | --- | --- | --- |
| A. keep one instance, `noeviction` + alert on OOM rejections | redis_exporter `redis_errorstat_total{err="OOM"}` (Redis ≥ 6.2), alert on rate > 0 | fail-closed ✔ | pass-through to the primary at OOM; alert makes it visible |
| B. two instances: limiter `noeviction`, cache `allkeys-lru` | second Redis (infra, connection config) | ✔ isolated from cache memory | evicts freely — what a cache should do |
| C. limiter keys without TTL under `volatile-lru` | — | not evictable, but buckets never expire → one key per client IP forever (unbounded) | ✘ rejected |

**Decision (owner, 2026-12-11): A** — one Redis, `noeviction` stays; alert `RedisRejectingWritesOOM` (`observability/prometheus/rules/redis.rules.yml`, runbook in `observability.md`). Metric check (owner, Prometheus): redis_exporter v1.67 exposes INFO errorstats as `redis_errors_total{err}` (not `redis_errorstat_total`); after the drill `err="OOM"` = 2, matching `errorstat_OOM:count=2`. The series only exists after the first OOM reply, so `increase()` alone misses the burst that creates it — the rule adds a "new series" clause (`unless … offset 5m`); promtool: 3 cases pass, and the same tests **fail** against an increase-only rule (negative check, assistant). Production note (P11.7 ElastiCache): its default `volatile-lru` would reset the limiter — set `noeviction` on the cluster or give the limiter its own instance (option B).

## P4.5 — restart vs persistence (owner runs 2026-12-11, `scripts/p4-redis-restart-drill.sh`, outputs `docs/perf/runs/p4-5-crash.txt`, `p4-5-graceful.txt`)

Local persistence: RDB `save 3600 1 300 100 60 10000`, AOF off. Per run: `SAVE` (snapshot S: version key V1 + page P(V1), no limiter bucket) → PATCH A → list shows the new version → 5 `rag_answer` tokens spent (Remaining 5) → stop Redis → launchd (`KeepAlive`) restarts it.

| | crash (`kill -9`) | graceful (`SHUTDOWN SAVE`) | prediction |
| --- | --- | --- | --- |
| Redis back after | **600 ms** (launchd restarted at once, no 10 s throttle seen) | 611 ms | ~10 s ✘ (faster) |
| list reads while down | 200 (1 read; Redis error → replica) | 200 | ✔ |
| version key after restart | **V1 from S** (pre-write) | V3 (post-write) | ✔ |
| list after restart | **A v37 while the primary has v38 — stale for 61.5 s**, until P(V1) expired (its PTTL at `SAVE` was 64.9 s) | fresh at once (v39) | ✔ (45–70 s) |
| `RateLimit-Remaining` of the next POST | **9** (5 spent tokens refunded; bucket did not exist in S) | **4** (10 − 5 − 1) | ✔ |

Findings:

1. **A crash restores the cache to the snapshot, including the version key and pages with their absolute expiry → the list serves pre-write data after a successful write, for the rest of the page TTL, and nothing invalidates it** (the outbox row was already processed before the crash). Bounded by the TTL (≤ 75 s) but it breaks the "write → fresh list" behaviour P3.6e restored; If-Match from such a list → 412.
2. The window is wider than "last second": anything written after the last RDB save is lost. With `save 3600 1 …` and our low write rate the last save can be up to an hour old — the drill's `SAVE` was 820 s after the previous one.
3. **Limiter state rolls back too:** tokens spent after the snapshot are refunded (crash: Remaining 9). Bounded overspend: ≤ one bucket capacity per client (and per global bucket) per crash.
4. The same shape will appear on a **failover to a lagging replica** (P4.6): the new primary has an older version key → stale pages.
5. Graceful restart loses nothing (`SHUTDOWN SAVE`), and the downtime (~0.6 s) was invisible to list readers.

**Decision (owner, 2026-12-11): C** — `src/infrastructure/redis.ts` starts a new list version on every `ready` (initial connect and each reconnect; fire-and-forget, never rejects; failure logged). Covers snapshot restore and a failover to a lagging replica (P4.6) without touching Redis persistence; limiter refund after a crash accepted as bounded (≤ one bucket per client per crash; AOF would be the only stricter fix). Every process with a Redis client bumps on start (API, worker, MCP server, ingest CLI): one miss per hot key each time. Test `src/infrastructure/redis-reconnect.test.ts` (mocked client: bump on connect and on reconnect with a new value; a failing `SET` is logged, `start()` succeeds, no unhandled rejection) — both cases fail with the call removed (negative check, assistant). **Live re-run (owner, 2026-12-11, `docs/perf/runs/p4-5-crash-after.txt`):** Redis back 593 ms after `kill -9`; the version key read right after `PING` was already a NEW value (neither V1 nor V3 — a client reconnected and bumped before the script looked; the restored V1 was not observed); API reconnected 270 ms after Redis was back; **list fresh from the first read** (A v40 = primary; run 1: stale 61.5 s); `RateLimit-Remaining` 9 (refund, as accepted).
