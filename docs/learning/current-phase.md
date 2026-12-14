# Current phase: none selected

_Read at session start. P10.7 app-level write idempotency closed with open items 2026-12-13 (owner; `phases.md` → Phase 10 → P10.7, `docs/progress/kubernetes.md` → P10.7; step f — UI key — done the same day, only drill g open). P13 Angular UI closed with open items 2026-12-12 (`phases.md` → Phase 13, `docs/progress/ui.md`)._

Owner order (2026-12-12): P12 Auth → P13 Angular UI → **selected open items** (done: P10.7 incl. f, P11 trivy gate built; session 39 added: Ollama bound, P5.4b, `/v1/metrics` edge block, `EnvoyMetricsMissing`, documents topology int test) → all live drills at the very end.

**Next task:** **C: backup + PITR** below (plan + D1–D4 approved by the owner 2026-12-14) — C0 recon (owner runs the SQL). Live board closed with open items 2026-12-14 (below: B7 disruption drills + kind 500 streams → the live round at the end). Later: `phases.md` "Open at closure" items / the live round (P8 adversarial re-run, P9 HPA timeline, P11 destroy runbook). Owner backlog: `docs/session-log.md` → Known issues.

Done 2026-12-14 (session 41): **`x-canary` restriction** (option A: api key + 10 req/s per match) — applied and verified in kind by the owner (`docs/progress/kubernetes.md` → "`x-canary` restriction"; open there: canary log-header check, route tests).
Done 2026-12-14 (session 42): **trivy gate first run** red → cross-spawn bumped, 4 nginx CVEs accepted until 2026-12-28 → green on PR #24 (`docs/progress/cloud.md` §7).
Done 2026-12-14 (session 43): **board rank rollout** finished (below); **CI `integration` job** (PG/Redis/RabbitMQ service containers, all `*.int.test.ts`; PR #28 green per owner); **`movies-web` on the official nginx 1.30.9** — `.trivyignore` emptied (`cloud.md` §7).

## C: Backup + PITR (owner request 2026-12-14; plan and D1–D4 approved 2026-12-14; revised after C0 → option A)

Goal: prove RPO (bounded by `archive_timeout`), measure RTO for the ~1 GB cluster, and prove a backup restores. A replica is not a backup (a `DROP` replicates in ms); PITR = base backup + archived WAL replayed to a target time. Details and results: `docs/progress/backup.md`.

**C0 found pgBackRest already in place** (owner's setup: stanza `demo`, repo `~/software/postgresql/pgbackrest`, `retention-full=2`, `archive_command = pgbackrest … archive-push %p`, `archive_timeout=60`, 249 segments archived, 0 failed). **Option A (owner, 2026-12-14):** pgBackRest stays the system of record (`archive_command` untouched); the restore mechanism is studied natively (`pg_basebackup`, `recovery.signal`, `recovery_target_time`, `restore_command`) and compared with `pgbackrest restore`. No app code, migrations or npm dependencies.

Decisions: **D1** (revised) the archive is pgBackRest's repo; native base backups go to `~/pg-backup/` outside the repo (LAB: same disk as the data — a disk loss takes both). **D2** `archive_mode = on` (already). **D3** no primary restart needed so far (`archive_command`/`summarize_wal` are reloadable). **D4** restores go to a throwaway cluster on :5440; the primary and the app are never touched by a drill.

- [x] C0 recon — `scripts/c0-backup-recon.sql` → `docs/perf/runs/c0-backup-recon.txt` (owner, 2026-12-14)
- [x] C1 audit (owner, 2026-12-14; `backup.md` → C1: only an 18-month-old backup, 1381 WAL segments 1.0 GB, verify ok, retention never ran) — original item: `pgbackrest info` / version / log, what `archive-push` does (compression, checksum, no overwrite, sync vs async), archive size vs WAL written (the `archive_timeout` padding); drill (later, approval): broken archiving → WAL piles up in `pg_wal`
- [x] C2 (owner, 2026-12-14; `backup.md` → C2: pgBackRest full 12.1 s 976 → 194 MB; pg_basebackup 13.7 s; PG 17 can't verify tar → use `-Fp`; guide `docs/backup-restore.md`) — original item: native `pg_basebackup` (tar, manifest, fast checkpoint) + `pg_verifybackup`, and `pgbackrest backup`; size and duration of both
- [x] C3 (owner, 2026-12-14; `backup.md` → C3): (a) pgBackRest PASS, RTO 3.2 s; (b) native PASS, RTO 2.2 s; finding: the replayed lock of the stop transaction blocks reads of that table while paused — original item: PITR drill on :5440, database `pitr_drill` (not `nebula`): note T, "accidental" `DROP TABLE`; (a) native: base backup + `recovery.signal` + `restore_command = pgbackrest archive-get` + `recovery_target_time = T`; (b) `pgbackrest restore --type=time`; table back in both; RTO and real RPO
- [x] C4 (owner, 2026-12-14; `backup.md` → C4): PASS — native incremental 0.8 s / 58 MB vs pgBackRest file-level incr 6.8 s / 198 MB → 62.5 MB; combine 2.3 s; `summarize_wal` now on. Open: pgBackRest block incremental (`repo1-block`) — original item: incremental: PG 17 (`summarize_wal=on`, `pg_basebackup --incremental`, `pg_combinebackup`) vs pgBackRest diff/incr
- [x] C5 (2026-12-14; `backup.md` → C5): 4 archiving alerts, 13 promtool cases; drill: `PgWalArchivingFailing` pending +4.5 min, firing +6.6 min after the break, backlog drained in 23 s after the fix; defect fixed (`PgWalArchiveStale` duplicated Failing). Open: `pg_wal` growth / `PgWalDirectoryLarge` and `PgWalArchiveStale` never seen live; retention check after the next full
- [x] Retention check (owner, 2026-12-14; `backup.md` → Retention): third full → June 2025 set + old WAL expired in 0.48 s, archive 1.2 GB → 124 MB; PITR window now from 2026-12-14 18:16. Open: no backup schedule
- [ ] C6 (optional) offsite repo (MinIO as pgBackRest `repo2`, S3 type) + restore from it

Production mapping (→ `docs/progress/cloud.md` at the end): RDS automated backups + PITR do C1–C3; RPO/RTO, retention and restore tests are still ours to define and prove.

## Live board (owner request 2026-12-14: "B"; plan approved: D1 viewer+, D2 `rank` in board items, D3 keep the 1 s outbox poll; closed with open items 2026-12-14)

Other users' changes appear on an open board. Mechanism, decisions, failure modes: `docs/progress/ui.md` → "Live board". Branch `board-live` (6 commits `3783e3f`…`819c3f0`, **not pushed**; the commits were first made on `ci-integration-nginx` by mistake — `board-live` was moved onto them, see session log).

- [x] B1 producer: outbox handler → Redis Stream `movies:board:events` (`3783e3f`)
- [x] B2 `GET /v1/board-events` SSE, per-process fan-out hub, catch-up / `reset` (`4f0c8ea`)
- [x] B3 `rank` in board items, cache prefix `movies:v3:board:` (`88942c5`)
- [x] B4 Envoy rule `events` matches `/v1/board-events` (`fa8052b`)
- [x] B5 UI: live events by version, queue during save/load, indicator (`7498ae7`)
- [ ] Owner: `npm run test:integration -- src/workers/cache-invalidation.int.test.ts src/routes/board-events.int.test.ts src/routes/movies-board.int.test.ts`; `npm test -- src/routes/route-protection.test.ts`; push + PR (CI: `integration`, `ng test`)
- [ ] Owner: kind — new API tag (`deploy/k8s/shared/kustomization.yaml`, now `board-rank.1`), rebuild `movies-web` + `rollout restart`, `kubectl apply -k deploy/k8s/gateway`; two browsers: move in one, see it in the other (~1 s)
- [x] B6 (assistant, 2026-12-14, uncommitted): `observability/prometheus/rules/board.rules.yml` — `BoardEventLagHigh` (p95 > 5 s, ≥ 5 events/5m, for 10m), `BoardStreamResets` (> 10 % of stream ends, > 3/5m, for 10m; a Redis-restart burst doesn't fire); promtool tests `tests/board.rules.test.yml` (8 cases, mutation-checked); inhibition `RedisDown`/`OutboxBacklogTooOld`/`PostgresDown` → board alerts (`alertmanager.yml`); Grafana row "Live board (B6)" in `movies-api.json`; runbooks in `observability.md`. Owner: `up -d --force-recreate alertmanager` (single-file bind mount), Prometheus `curl -X POST localhost:9090/-/reload` (rules dir is a directory mount), check that the row renders in Grafana
- [ ] B7 (owner drills; fan-out done 2026-12-14 → `docs/progress/ui.md` → "B7 fan-out drill": run 1 lost 21/60 writes to old-build kind API/canary consumers → rule `docs/practices.md` §2.1; run 2 host only: 11 940/11 940 delivered, p95 923 ms, resume OK. Open: Redis restart, API rollout with open streams, 500 streams on kind with the new image): fan-out script `scripts/board-fanout-drill.ts` 200–500 SSE connections (PATCH → delivery p95; hypothesis ≤ 1.5 s, dominated by the 1 s poll), Redis restart (all streams `reset` → reload), API rollout with open streams

## Board rank rollout (owner request 2026-12-14; done 2026-12-14 — PRs #24, #26 PATCH fix, #27 contract, #28 kind tag)

Board view with Jira-like columns per status and manual card order. Design and decisions: `docs/progress/postgres.md` → "Board rank"; UI: `docs/progress/ui.md` → "Board view"; rollout order + owner commands: `docs/practices.md` §3 (single home of the steps' state).

- [x] 1 Expand migration `1797232821405` (nullable `rank numeric`, `movies_rank_finite` NOT VALID)
- [x] 2 Dual write (INSERT / status change → top of the column)
- [x] 3 Backfill script `scripts/backfill-movie-rank.ts` (no version bump — owner)
- [x] 4 Index migration `1797233377065` (CONCURRENTLY `(status, rank, id)`)
- [x] Owner: integration tests (`movies-board`, `movies`, `rank-backfill`) + route tests `movies.test.ts` — passed 2026-12-14 after fixing a 500 on every PATCH (`42P08`, `$2` varchar vs text; PR #26)
- [x] Owner: app DB — P5.4b, rank column, backfill (1 000 009 rows ranked, 0 NULL), index (`indisvalid = true`) — 2026-12-14. Open: HOT/dead tuples after the backfill (`n_tup_upd`, `n_tup_hot_upd`, `n_dead_tup`), `EXPLAIN` of a column page (query in `docs/practices.md` §3 — the first attempt sorted the unaliased `rank::text` column)
- [x] 5 Contract: migrations `1797237973392` (5a) / `1797237973393` (5b), backfill script/module + transitional tests deleted (2026-12-14). Owner: int tests passed (after `TRUNCATE` of `movies_test`: leftover NULL-rank rows failed 5b's VALIDATE with 23514 — rolled back cleanly); app DB `\d movies` → `rank numeric NOT NULL DEFAULT (- EXTRACT(epoch FROM clock_timestamp()))`, `movies_rank_finite` validated
- [x] 6 API: board read + `position` move
- [x] 7 UI board (`?view=board`)
- [x] Owner: kind image bump (`movies:board-rank.1` + `movies-web` rebuilt, 2026-12-14; migrate Job completed, API/web pods ready) and board working in the browser via `https://127.0.0.1:8443` (owner, 2026-12-14). Not reported: "Move…" keyboard path, 409 reload with two tabs, CSP console with the CDK drag preview

## Open side tasks from 2026-12-13 (details in the linked homes)

- **kind image `board-rank.1`** (deployed by the owner 2026-12-14) carries all code up to PR #27 — incl. the Ollama bound, P5.4b and the PATCH fix below; the migrate Job ran (nothing pending: the app DB was migrated by hand).
- **Reviews on local Ollama** (`de1e256`) → `docs/progress/messaging.md`. (The kind worker runs it since image `live-review.1`.)
- **Ollama concurrency bound** (2026-12-13, owner-approved): review prefetch 1 for `ollama` (`docs/progress/messaging.md` → "Review prefetch per generator"), ingestion embeds ≤ 2 per document (`docs/progress/rag.md` → Ollama contention). Verified (owner, 2026-12-13): `k6:contention` contention p95 911 → 106 ms (100% overlap), ingestion 0 failures, 2.24 s/document. In kind since `board-rank.1`; worker log `reviewPrefetch: 1` not reported.
- **Ask answer streaming** `POST /v1/agent/ask/stream` (`933bc30`) → `docs/progress/agent.md` → "Ask streaming". Route tests (`agent.test.ts`, `route-protection.test.ts`) passed (owner, 2026-12-13); the Envoy rule was applied with the gateway kustomization under `k6:rollout` (0 failed, 2026-12-13). Open: buffering through Envoy not checked.
- **Live review text** (approved 2026-12-13: option A Redis Streams, viewer+, `GET /v1/review-events/:id`) → `docs/progress/messaging.md` → "Live review text". Step 1 (`ddd544f`) and step 2 (`cd5cec0`) done; route + integration tests passed (owner); stream verified in kind through Envoy (owner; API tag `live-review.1` — the first `deploy.sh` changed nothing because `newTag` was still `p13.8`); gateway apply under `k6:rollout`: 0 failed of 18001. **Not reported:** UI draft in the browser; kind worker logs free of Redis errors.
- **P10.7 f — UI idempotency key** (`81a7236`) → `docs/progress/ui.md` → Edit. **Not verified:** in the browser (PG stopped → Save → Retry → exactly one new version); kind `movies-web` rebuilt 2026-12-14 (board deploy), so the code is there.
- **P5.4b reconciliation of stuck review jobs** (2026-12-13, owner-approved, migration `1797171495622`) → `docs/progress/messaging.md` → P5.4b; alert `ReviewJobsReconciled`. Migration applied on the app DB (owner, 2026-12-14, before the rank column); int tests now run in CI `integration` (PR #28 green per owner). **Not verified:** a reconciliation seen live (`review_reconciliation_total`).
- **`/v1/metrics` blocked at the edge** (`d510401`, rule `metrics-deny`) → `docs/progress/auth.md` → Open items. Verified live (owner): 404 + `ROUTE_NOT_FOUND`, also with `x-canary`. Not reported: agent targets still up.
- **Alerts `ReviewJobsReconciled`, `EnvoyMetricsMissing`** → `docs/progress/observability.md` (runbooks). promtool-tested; Prometheus not recreated, never seen firing live.
- **Documents topology int test** (`6d9db8c`, `src/messaging/document-topology.int.test.ts`) — runs in CI `integration` since PR #28 (green per owner).

Done the same day (no open items here): UI Ask screen `/ask` (`102484c`), agent thinking switch (`3fe3e4f`), run guide `docs/running.md` (`e26adda`); `trust proxy` recorded as not applicable in kind (`auth.md` → Open items).
