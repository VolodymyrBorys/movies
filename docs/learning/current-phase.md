# Current phase: P4 — Redis caching, replication and failure behavior

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P3 (PostgreSQL internals; closed with open items 2026-12-11): `docs/learning/phases.md` → Phase 3 (list "Open at closure"), `docs/progress/postgres.md`._

## Status (current since 2026-12-11; plan not yet proposed)

Carried into P4 from P3: the list cache is filled from the primary (P3.6e, option B), so the miss burst after each `movies:list:version` bump now lands on the primary — not measured (stampede exercise below). Redis also backs the fail-closed rate limiter of the billable endpoints (P7.5).

**Next task:** start P4 per the working agreement: re-check the plan below against the code (`src/infrastructure/redis*`, list cache in `movies.service.ts`, `rate-limiter.ts`, P2 baseline), list required approvals (Redis config, replica/Sentinel infra, dependencies), propose steps + proofs, wait for approval.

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
