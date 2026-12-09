# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-09 (session 27) · P11 closed; P3 current — P3.1–P3.4 done (outbox retention, ASC keyset index online, VACUUM/VM, concurrency tests)

Branches, none pushed: `p11-session-25-save` — `40b7bf5` (P11.7 docs + P11 closure). `p3-postgres` (from it) — `b1d864d`, `10e174b`, `fd2ea17`, `33844d8`, `27df625`, `30eebe6`, `ed69a72` + this save.

### Completed
- P11: reject drill attempted, failed (wrong run picked, `cancelled`) → deferred. P11.7 docs (`cloud.md` §10–§13: kind ↔ EKS, managed vs self-hosted **accepted**, cost estimate, destroy runbook not run). P11 closed with open items (`phases.md` → Phase 11).
- P3 became current (plan approved). P3.1: outbox diagnostics; cache-invalidation claim `ORDER BY available_at, id` (fix); retention in the worker (`src/workers/outbox-retention*.ts`, metrics `outbox_retention_*`); dead tuples/autovacuum/space reuse measured.
- P3.2/P3.3: keyset index DESC → ASC via two TS migrations (`CREATE`/`DROP INDEX CONCURRENTLY`) applied on `nebula` under pgbench load; `n_distinct`, buffer cache, visibility map + VACUUM measured.
- P3.4: `src/infrastructure/postgres-concurrency.int.test.ts` (lost update vs `FOR UPDATE`, write skew vs SERIALIZABLE + retry).
- `CLAUDE.md`: current phase P3, outbox retention bullet, TS-migration exception + ASC keyset index.

### Decisions (why: `docs/progress/postgres.md`, `cloud.md` §11)
- §11 managed vs self-hosted accepted: RDS, ElastiCache, RabbitMQ in-cluster (P5.4b prerequisite).
- Retention 7 days; dead-lettered never deleted; batches `ORDER BY id`, no index on the done column (watch `outbox_retention_duration_seconds`).
- TS migrations with `noTransaction()` allowed only for statements that cannot run in a transaction; up step starts with `DROP INDEX CONCURRENTLY IF EXISTS`.
- Keyset index `(created_at, id)` ASC; no `SET STATISTICS`; no autovacuum tuning for `movies`; PgBouncer deferred.
- Extensions created by the owner's approval: `pgstattuple` (`nebula`, `movies_test`), `amcheck`, `pg_buffercache` (`nebula`).

### Verification
- Assistant: `npx tsc -p .` OK after each change; `npm test` 907 passed, 132 failed = route tests `listen EPERM` (sandbox, known).
- Owner: `npm run test:integration` passed three times (claim order, retention, concurrency file); psql scripts `scripts/p3-*.sql` (outputs `docs/perf/runs/p3-*.txt`); `migrate:up -- 1` ×2 on `nebula` under pgbench (0 failed, amcheck `heapallindexed` passed, 0 lock waiters in 137 snapshots); `VACUUM (VERBOSE) movies`.
- **Not verified:** retention in a running worker (only tests); lock view during `CREATE INDEX CONCURRENTLY` (`\watch 0.5` rejected under uk_UA locale); migration durations; probe-row DELETE count; `shared_buffers` 1 GB experiment; P11.7 destroy runbook.

### Known issues
- `docs/perf/runs/p3-3d-drop-watch.txt` kept growing after its commit (monitor left running until 15:14); committed with this save.
- Local `master` is behind `origin/master` (`git log master..HEAD` lists P9–P11 merges); branches `p11-session-25-save`, `p3-postgres` not pushed, no PR.
- `.env.example: Operation not permitted` in `git status` (sandbox); owner to confirm the file is intact.
- Carried over: P11 open items (reject + red-run drills, trivy gate, destroy runbook, unverified prices — `phases.md` → Phase 11); `*.tfplan` files to delete (owner); collector config `c806dce` not validated; P5–P10 open items.
- Sandbox: no docker, no `~/.kube`, no local ports, no `gh` auth; `.env*` unreadable.

### Next steps
1. P3.5 — pool exhaustion + lock drill: proposal is in this checkpoint's last answer → write `scripts/p3-lock-drill.sh` (psql holds `FOR UPDATE` on one movie, 20 parallel PATCH + GET other id + `/readyz`, snapshots of `pg_stat_activity`/`pg_blocking_pids()`/`pg_pool_connections`); hypothesis: one row lock exhausts the pool (10) → whole API + `/readyz` fail; timeouts surface as 500 (not checked in `errors.ts` fully). Then propose fixes (write `lock_timeout`, 503/504 mapping, `idle_in_transaction_session_timeout`).
2. P3.6 — replica lag (`pg_wal_replay_pause()` on one of the two local replicas, `PG_REPLICA_*` set for the drill).
3. Close P3, then P4 Redis (owner order).
4. Owner: push `p3-postgres` and open a PR when ready.
