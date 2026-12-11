# Current phase: P4 — Redis caching, replication and failure behavior

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P3 (PostgreSQL internals; closed with open items 2026-12-11): `docs/learning/phases.md` → Phase 3 (list "Open at closure"), `docs/progress/postgres.md`._

## Status (current since 2026-12-11; plan approved 2026-12-11)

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

**Next task:** owner decision: P4.6 (replica + Sentinel; new infra, separate approval) or close P4.

## Owner decisions (2026-12-11)

- Plan and order below approved. P4.6 (replica + Sentinel) decided after P4.3–P4.5 (new infra, separate approval).
- P4.2 only if P4.1 shows the need or as a deliberate exercise; variant chosen by the owner from P4.1 numbers (recommendation: in-process single-flight; SWR would undo P3.6 freshness). Remove `any` in `REDIS.get/set` together with P4.2.

## Steps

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

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-11)

#### Phase 4 — Redis caching, replication and failure behavior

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
