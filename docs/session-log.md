# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-11 (session 29) · P3 closed (P3.6e/f); P4 Redis done and closed; P2 is the current phase

Branch `p3-session-27-save` (not pushed): `a0e062f` (P3.6e re-run), `0a153f5` (P3.6f alerts + owner's `.env.example` `PG_LOCK_TIMEOUT_MS`), `27d7778` (close P3), `9ca285a` (P4.0–P4.2), `f73e203` (P4.3), `ee2a717` (P4.4), `cc98060` (P4.5), `f77745f` (close P4, start P2), save commit (this file, archive, implementation-status).

### Completed
- P3.6e: drill re-run after option B — list fresh during the replica pause (was stale 71 s), If-Match from the list → 200; drill preflight accepts `movies-api:health-read`.
- P3.6f: byte-based replication alerts from the exporter's existing legacy queries (no exporter config change); `PostgresReplicaReplayStalled` fired + resolved live. P3 closed with open items.
- P4.0 recon; P4.1 version-bump miss storm (0.07 duplicate PG queries per key per version); P4.2 skipped.
- P4.3: node-redis 6.x `timeout` covered only the wait to be sent → stalled Redis held list/PATCH/limiter for the whole stall; fixed with `rejectInFlight` + 100 ms.
- P4.4: evicting policies silently reset the rate limiter; `noeviction` kept + `RedisRejectingWritesOOM`.
- P4.5: crash restored an old version key from RDB (list stale 61.5 s after a PATCH) → new list version on every Redis `ready`. P4 closed with open items; P2 made current (plan not yet proposed).

### Decisions (why: `docs/progress/postgres.md` → P3.6f, `docs/progress/redis.md`)
- Replication alerts: replay position frozen while behind (not a lag threshold); slot alerts for `max_slot_wal_keep_size = -1`.
- No stampede protection without measured need (P4.2, option A).
- Redis reply timeout 100 ms with `rejectInFlight` (P4.3, option A; circuit breaker deferred).
- One Redis, `noeviction` (P4.4, option A); limiter refund after a crash accepted (P4.5, option C).

### Verification
- Assistant: `npx tsc -p .` clean; `npx vitest run` last: 927 passed, 133 failed = `listen EPERM` (route tests, metrics-server, the stalling-Redis test; sandbox); `npm run k6:typecheck` + `k6 inspect` of `version-bump.ts`; `promtool check/test rules` all files pass, incl. negative checks (replication: idle; Redis OOM: increase-only rule fails the new-series case; reconnect test fails with the bump removed); `bash -n` on all new drills.
- Owner: P3.6e route tests + drill; P3.6f live alert; P4.0 recon; P4.1 k6 runs + Prometheus counts; `redis.test.ts` (after an `instanceof` fix); P4.3/P4.4/P4.5 drills before and after the fixes.
- **Not verified:** `npm run test:integration` after the P3.6 and P4 changes; `RedisRejectingWritesOOM` firing live (Prometheus reload not confirmed); 100 ms timeout under load; P4.1 b400 run formally invalid (109 dropped iterations, 380 ms stall unexplained).

### Known issues
- Unidentified clients: 7 `movies-api:primary` sessions on PG (pre-P3.5 code) and 2 node-redis connections — hypothesis: kind pods.
- `max_slot_wal_keep_size = -1` on the local primary (alerted, not changed).
- Carried: CI runs no migrations; `deploy.sh` would apply P3.2 expand+contract back to back; P11 open items (reject + red-run drills, trivy gate, destroy runbook, prices); `*.tfplan` to delete (owner); collector config `c806dce` not validated; P5–P10 open items. Sandbox: no docker, `~/.kube`, local ports, `gh` auth; `.env*` unreadable (git cannot stage `.env.example` here).

### Next steps
1. P2: re-check the plan in `current-phase.md` against `load/k6/` and `docs/perf/baseline.md`, propose steps (P2.2 cold reads first — Redis-outage capacity of the replica path; 100 ms timeout under load), wait for approval.
2. Owner: `npm run test:integration`; `curl -X POST localhost:9090/-/reload` if not done; push `p3-session-27-save`.
3. Owner (optional): identify the old processes (`SELECT pid, client_addr, backend_start FROM pg_stat_activity WHERE application_name = 'movies-api:primary'`).
