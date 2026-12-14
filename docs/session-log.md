# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-14 (session 44) · Live board B6/B7 + two gap-detection fixes, phase C Backup + PITR closed, phase V planned

Branch `board-live` (checked out). Commits: `e9691fb` B6, `cc32b9e` drill script, `7b0166b` docs, `7c80d2c` gap fixes — **pushed by the owner up to here, CI green, no PR yet**; not pushed: `4aa9786` B7 results + practices §2.1, `f8dac29` drill marks, `c8c23b2` C0–C2 + guide, `ce75934` C3, `42a43f1` C5, `c60646a` C4, `ffa9d82` retention, `6ea0149` phase C closure, plus this save (uncommitted). Owner's, untouched: three `docs/perf/runs/2026-12-13T1*-search-contention.json`, two `…-board-fanout-{redis,api}-restart.json` (runs without a disruption — delete or keep).

### Completed
- Live board B6 (alerts, inhibition, Grafana row, runbooks) and B7 fan-out drill (`docs/progress/ui.md` → "Live board", "B7 fan-out drill"); live board closed with open items → `phases.md` → "Selected open items round".
- Two production bugs found by the first int-test run, fixed in `7c80d2c` (`ui.md` → "Bugs found by the first int-test run").
- `docs/system-overview.md` (Ukrainian explainer of the whole system).
- Phase C Backup + PITR, C0–C5 + retention, closed with open items (`docs/progress/backup.md`, how-to `docs/backup-restore.md`, `phases.md` → Phase C, `cloud.md` §14).
- Phase V Video playback planned; D1–D5 approved; V1 plan written, decisions V1-a…d pending (`current-phase.md`).

### Decisions (owner unless noted)
- Live board gap rule: `Last-Event-ID` < `recorded-first-entry-id` and `entries-added` > `length` (assistant; `max-deleted-entry-id` is XDEL-only); a failed catch-up = reset `catchup_failed`.
- A new side effect in a shared outbox handler ships to every consumer before anything relies on it (option A, `docs/practices.md` §2.1).
- Phase C: keep the owner's pgBackRest as system of record, study restore natively (option A); D1 archive = pgBackRest repo, native backups `~/pg-backup/`; restores only on :5440; `summarize_wal` turned on (stays on).
- Phase V: D1 synthetic `ffmpeg` video, D2 MinIO from P11 with own bucket/user, D3 `@aws-sdk/*` + `hls.js` + `ffmpeg`, D4 `media_assets` table + outbox, D5 V1–V4 (V5 optional).

### Verification
- Assistant: `npx tsc -p .` OK after each change; `npx vitest run src/modules/movies/` 121 passed; route/metrics-server tests fail in the sandbox only with `listen EPERM`; promtool: all rule files + 10 test files green, new rules mutation-checked (board, archiving); `bash -n` of the drill scripts.
- Owner: board int tests + route-protection green, CI green on the push; B7 run 1 (21/60 writes lost to old-build kind consumers) and run 2 host-only (11 940/11 940, p95 923 ms, 0 resets); C1 `pgb verify` OK; C3 PITR PASS both paths (RTO 3.2 s / 2.2 s); C4 PASS; C5 drill (`PgWalArchivingFailing` firing +6.6 min, resolved 23 s after the fix); retention (archive 1.2 GB → 124 MB).
- **Not verified:** B7 Redis/API restart drills (marks never triggered), live board in kind (old image) and two browsers; `catchup_failed` path; `PgWalArchiveStale`/`PgWalDirectoryLarge`/`PgArchiverMetricsMissing` live; backup schedule, C6 offsite, full-loss restore; phase V: nothing run yet.

### Known issues / carried over
- kind runs `board-rank.1` (no live-board producer) and canary `p9.5`: both steal outbox events (§2.1). The owner scaled kind API + canary to 0 (and possibly deleted the HPA) for B7 run 2 — restore with a new image via `deploy.sh`.
- `git switch` fails in the sandbox (`.env.example`) → branches in the owner's terminal.
- CLAUDE.md "Current state" outdated (board, live board, CI integration, nginx, phase C, phase V) — update proposed in sessions 43/44, not applied.
- Native backups under `~/pg-backup/` (C2–C4, several GB) to remove (owner); `repmgr/` inside the PG data directory; no `archive-push` log file (cause unknown).
- From session 43: dead code after the rank contract; `npm audit` (1 high) not analysed; Grafana list-cache panels miss `movies_board`; HOT/EXPLAIN after the backfill.
- Older: canary log-header check, route tests after the logger change, `k8s:validate`; Prometheus recreate for `ReviewJobsReconciled`/`EnvoyMetricsMissing` (owner said docker + Prometheus were updated this session — not confirmed for those two); UI review draft + P10.7 f/g in the browser; `*.tfplan` to delete; limits per process; reconciled messages without trace context; `/healthz`/`/readyz` public via Envoy.

### Next steps
1. Owner: V1.0 recon (3 commands in `current-phase.md`) + decide V1-a…d.
2. Assistant: record the decisions, V1.1 (`scripts/media/`: sample video, `mc` setup), then V1.2 API.
3. Owner: push the unpushed commits, open PR `board-live` → `master`; kind on a new image (API + canary + `movies-web`), restore replicas/HPA.
4. Owner: approve or edit the CLAUDE.md "Current state" update (proposed below in this session's summary).
