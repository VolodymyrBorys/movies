# Current phase: P2 — Load testing and performance baseline (rest)

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P4 (Redis; closed with open items 2026-12-11): `docs/learning/phases.md` → Phase 4 (list "Open at closure"), `docs/progress/redis.md`. Before it: P3 (PostgreSQL; closed with open items 2026-12-11)._

## Status (current since 2026-12-11, owner; plan not yet proposed)

Done earlier (2026-11-22/23): P2.0 smoke, P2.1 cached 100–1600 req/s (no knee, k6 side only). Deferred then: cached 3200+, P2.2 cold, P2.3–P2.8 (`docs/perf/baseline.md` → Next). P4.1 measured the version-bump miss storm (= P2.5) with `load/k6/version-bump.ts`.

Why now (from P3/P4 findings): a Redis outage or stall sends every list read to the replica (P4.3) and every miss to the primary (P3.6e) → the cold path is the capacity limit during a Redis incident; the 100 ms Redis reply timeout is unvalidated under load (P4 open item 3); b400 (P4.1) had an unexplained 380 ms stall.

**Next task:** re-check the plan below against the code and `docs/perf/baseline.md`, list approvals, propose steps + proofs, wait for approval.

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-11)

#### Phase 2 — Load testing and performance baseline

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
