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
