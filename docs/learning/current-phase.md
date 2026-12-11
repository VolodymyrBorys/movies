# Current phase: P2 — Load testing and performance baseline (rest)

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P4 (Redis; closed with open items 2026-12-11): `docs/learning/phases.md` → Phase 4 (list "Open at closure"), `docs/progress/redis.md`. Before it: P3 (PostgreSQL; closed with open items 2026-12-11)._

## Status (current since 2026-12-11, owner; P2.2 plan approved 2026-12-11)

Done earlier (2026-11-22/23): P2.0 smoke, P2.1 cached 100–1600 req/s (no knee, k6 side only). P4.1 measured the version-bump miss storm (= P2.5) with `load/k6/version-bump.ts`.

Why now (from P3/P4 findings): a Redis outage or stall sends every list read to the replica (P4.3) and every miss to the primary (P3.6e); the 100 ms Redis reply timeout is unvalidated under load (P4 open item 3); b400 (P4.1) had an unexplained 380 ms stall.

Plan revision (2026-12-11): since P3.6 a miss with Redis up reads the **primary**; the replica serves list reads only when Redis fails → P2.2 split into a/b/c/d (table in `docs/perf/baseline.md` → P2.2). Results and analysis live in `baseline.md`.

### Checklist
- [x] P2.2-0 `scripts/perf-window.ts` (read-only Prometheus queries over a run's window → table row + k6 vs server counts, cache, pools, PG, Redis, event loop max, GC, heap); live-checked by the owner (counts agree within 0.8%).
- [x] P2.2a cold on the primary: 50–1600 req/s green, no knee (API ≤ 0.3 cores). Runs with 3000 VUs invalid: k6 memory (3.7 GB) → laptop swap → host-wide stalls every ~23 s (GC and RDB ruled out). VU sizing rule recorded.
- [x] P2.2b Redis stopped → replica (closed 2026-12-11, owner): cached pattern 800/1600 green, p99 1.5–1.7 ms (faster than with Redis up); cold pattern at 1600 green twice (p95 0.49/0.53, p99 5.8/9.9 ms, API ≤ 0.34 cores, read pool never waited). Redis-side half of the latency check moved to P2.2c (Redis-up cached p99 6.5 ms in the evening vs 13.7 at 13:31 vs 1.6 in Nov; `--latency-history`/`commandstats` to be captured during the P2.2c baseline).
- [◐] P2.2c stalled Redis (`CLIENT PAUSE`) under load — P4 open item 3: 3 s and ~24 s stalls at 1600 req/s green (each stalled request ~101 ms via the replica, 0 wrong bodies, 0 false timeouts with Redis up). Open: 30 s pause re-run mid-run (recovery under load not measured).
- [ ] P2.2d repeatability: 2 more runs at 1600 for a and b (±10% p95).
- [ ] P2.8 report (after P2.2; P2.3 optional, decide then).

### Decisions (2026-12-11)
- Proposed by the assistant, owner continued with P2.2b without objecting — **confirm before P2.8**: skip P2.4 (`PG_POOL_MAX` 2/10/50; the pool never queued in valid runs), defer P2.6 spike / P2.7 soak; P2.5 = P4.1.
- No climbing above 1600 req/s on this laptop: beyond it k6 is measured, not the API.
- VUs: rate × expected latency × 10–20 (600 for 1600 req/s), never thousands.

- P2.2c (2026-12-11, owner): `read-cached.ts` at 1600 + `CLIENT PAUSE` 3 s / 30 s ALL; WRITE mode and the limiter out of scope (head-of-line already proven in P4.3; no writes under read-only load). `read-cached.ts` checks the body (page of 20) to catch reply mix-ups.

**Next task:** P2.2c 30 s pause re-run mid-run (command in `docs/session-log.md` → Next steps), close P2.2c, then P2.2d.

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
