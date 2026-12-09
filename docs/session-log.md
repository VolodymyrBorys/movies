# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-09 (session 28) · P3.5 done (pool + lock drill, fixes); P3.6a–e replica lag (fix B implemented, verification pending)

Branch `p3-session-27-save` (not pushed): `70fa427` (P3.5 drill + fixes), `731c5bf` (CLAUDE.md), `3a05e42` (P3.6 recon, replica config fix, drill, list cache fill from the primary), save commit (this file + CLAUDE.md). Working tree clean.

### Completed
- P3.5: `scripts/p3-lock-drill.sh` (3 owner runs). One `FOR UPDATE` held 20 s → 40/40 PATCH 500, unlocked GET by id 500, `/readyz` 503 (all predicted). Fixes: `PG_LOCK_TIMEOUT_MS` 500; `fromDatabaseError` in `errorHandler` (55P03 → 503 `RESOURCE_LOCKED` + `Retry-After`, statement timeout → 504, pool timeouts → 503 `DEPENDENCY_UNAVAILABLE`); `/readyz` on dedicated one-connection pools; `application_name` = `<SERVICE_NAME>:<pool>`. After: PATCH 503 in 0.6–2.8 s, unlocked reads 200, `/readyz` 200.
- P3.6a: `scripts/p3-replica-recon.sql` — primary :5432, standbys :5433/:5434, physical streaming, async, slots, `max_slot_wal_keep_size` unlimited.
- P3.6b preflight found a config bug: empty `PG_REPLICA_PASSWORD` passed validation but made `replica = null` (reads silently on the primary) → fixed (`!== undefined`) + regression tests.
- P3.6b/c drill (`scripts/p3-replica-lag-drill.sh`, owner): list from paused R1 stale vs fresh by id; If-Match with the list's version → 412; slot retains 0 bytes; cached list stale **71 s after R1 caught up in 50 ms**.
- P3.6d/e: option B — a list page that will be cached is read from the primary; replica only when Redis is down.

### Decisions (why: `docs/progress/postgres.md` → P3.5, P3.6)
- `lock_timeout` 500 ms on every app pool (worker claims already retry on error; migrations use their own 5 s).
- DB conditions stay 5xx (error budget) but typed; 503 for locks, 504 for statement timeout.
- Readiness = PostgreSQL reachable; pool saturation is the `PgPoolWaiting` alert's job.
- List cache fill from the primary (B); A/C/D rejected. Replica-lag alert must be byte-based.

### Verification
- Assistant: `npx tsc -p .` clean after every change; `npm test` last run 924 passed, 132 failed = `listen EPERM` in 7 files (route tests + metrics-server; sandbox, known); `bash -n` on both drill scripts; `loadConfig` probe via `node` (empty password → null before, → replica 5433 after).
- Owner: P3.5 drill ×3 (`docs/perf/runs/p3-5-lock-drill*.txt`); `npm run test:integration` passed after P3.5 (count not recorded); P3.6a recon; P3.6b/c drill run 1 (before fix B).
- **Not verified:** `src/routes/movies.test.ts` after the P3.6e mock change (owner); drill re-run after B; integration tests after the P3.6 changes; worker on the new code (`movies-worker:*` names); `.env.example` has `PG_LOCK_TIMEOUT_MS`; whether `node --watch` re-reads `.env`; miss burst on the primary after a version bump (P2.5).

### Known issues
- 8 sessions `movies-api:primary` (old code) on :5432 during the drills — most likely the worker not restarted (hypothesis).
- `max_slot_wal_keep_size = -1` on the owner's primary: a dead standby's slot can fill the disk (finding, config not changed).
- Carried over: `.env.example: Operation not permitted` (sandbox; owner to confirm intact); CI runs no migrations; `deploy.sh` would apply P3.2 expand+contract back to back; P11 open items (reject + red-run drills, trivy gate, destroy runbook, prices); `*.tfplan` files to delete (owner); collector config `c806dce` not validated; P5–P10 open items. Sandbox: no docker, `~/.kube`, local ports, `gh` auth; `.env*` unreadable.

### Next steps
1. Owner: `npx vitest run src/routes/movies.test.ts`; restart API + worker; `bash scripts/p3-replica-lag-drill.sh 2>&1 | tee docs/perf/runs/p3-6e-replica-lag-after.txt` (prediction in the script header: list fresh from the first poll, If-Match → 200).
2. Assistant: record the re-run (drill + route tests) in `postgres.md` → P3.6d/e.
3. P3.6f — byte-based replica-lag alert: check postgres_exporter replication metrics on the primary's `/metrics`, rule `bytes > 0 for N` + promtool test (needs approval: `observability/` change).
4. Close P3 (move the section to `phases.md`), then P4 Redis.
5. Owner: push `p3-session-27-save`; add `PG_LOCK_TIMEOUT_MS=500` to `.env.example` if missing.
