# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-14 (session 43) · Board rank rollout finished, CI integration job, official nginx, live board B1–B5

Merged by the owner: **PR #26** (`87a039e` PATCH 42P08 fix), **PR #27** (`8642b80` contract 5a/5b, backfill deleted), **PR #28** (`11cfaf6` kind tag `board-rank.1`, `8397ef0` docs, `0a37704` official nginx, `de39a5b` CI `integration`, `53602d3` globalSetup migrations in a child process). **Not pushed:** branch `board-live` = `3783e3f` B1, `4f0c8ea` B2, `88942c5` B3, `fa8052b` B4, `7498ae7` B5, `819c3f0` docs; this save is uncommitted in the working tree. Branch mishap: `git switch -c` fails in the sandbox (it reports `.env.example` as deleted), so B1–B5 were committed on the merged branch `ci-integration-nginx`; `board-live` was moved onto them (`git branch -f`). Local checkout is still `ci-integration-nginx` (6 ahead of origin). Owner's, untouched: `.env.example` (modified), three `docs/perf/runs/2026-12-13T1*-search-contention.json`.

### Completed
- Board rank rollout (`current-phase.md` → "Board rank rollout"; results `docs/progress/postgres.md` → "Board rank" → Rollout result).
- CI job `integration` (service containers, whole int suite) + `movies-web` on official `nginx:1.30.9-alpine-slim`, `.trivyignore` empty (`docs/progress/cloud.md` §7).
- Live board B1–B5 (`current-phase.md` → "Live board"; design `docs/progress/ui.md` → "Live board").
- Explained to the owner: HTTPS path 8443 → NodePort 30443 → Envoy (TLS terminates there), why the browser distrusts the local CA.

### Decisions (owner unless noted)
- Next work: fix CI + nginx, then B (live board), then C (backup + PITR); plan B approved with D1 viewer+, D2 `rank` in board items, D3 keep the 1 s poll.
- nginx: switch to the official image (option A) instead of waiting for `nginx-unprivileged` (stalled since 2026-10-19).
- Assistant: board events = snapshots + version via outbox → Redis Stream; one blocking reader per API process; gap detection by `max-deleted-entry-id`; streams closed at 120 s ±10 %.
- Assistant: integration globalSetup runs `scripts/migrate.ts` as a child process (in-process `.ts` migrations via jiti failed on an empty DB and Vitest hid the error).

### Verification
- Assistant: `npx tsc -p .` OK; `npx vitest run` 1210 passed / 223 failed (same 11 port-binding files, `listen EPERM`; +2 new route-protection cases); web `ngc` app + spec OK, eslint OK, prettier on changed files; `kubectl kustomize deploy/k8s/gateway` renders; Docker Hub API: `nginx:1.30.9-alpine-slim` digest, nginx.org changelog 1.30.9.
- Owner: int tests movies-board + movies (after the PATCH fix and after the contract) passed; app DB migrations + backfill + contract (`\d movies` shown); kind deploy `board-rank.1` + `movies-web`, board drag works; CI on PR #28 green (owner report).
- **Not verified:** B1–B5 int tests (`cache-invalidation`, `board-events`, `movies-board` rank shape), `ng test` for B5, live board in kind/browser, Envoy apply of B4; nginx 1.30.9 pod logs + CSP in kind; HOT/EXPLAIN after the backfill; "Move…", 409 two-tab, CSP console on the board; `npm audit` not analysed.

### Known issues / carried over
- `git switch` in the sandbox fails because of `.env.example` → create/switch branches in the owner's terminal.
- Dead code after the contract: `rank IS NOT NULL` in the board read, "neighbour has no rank yet".
- CLAUDE.md "Current state" outdated (board/live board/CI integration/nginx) — update proposed at the end of session 43, not applied.
- `npm audit`: 10 vulnerabilities (9 moderate, 1 high) not analysed; npm `allowScripts` warning.
- Grafana list-cache panels filter `cache="movies_list"` only (board cache not shown).
- From session 41: canary log-header check, route tests after the logger change, `npm run k8s:validate` (owner).
- From session 39: Prometheus not recreated (`ReviewJobsReconciled` / `EnvoyMetricsMissing` never live); worker log `reviewPrefetch: 1`.
- From session 38: UI review draft + P10.7 f retry in the browser, P10.7 g drill, canary on `p9.5`, `*.tfplan` to delete.
- Limits per process (host + kind worker double them); reconciled messages without trace context; `/healthz`, `/readyz` public via Envoy; whole-cluster silence not alerted.

### Next steps
1. Owner: `git switch board-live` (own terminal); optionally `git branch -f ci-integration-nginx origin/ci-integration-nginx`; run the int tests listed in `current-phase.md` → "Live board"; push `board-live` + PR (CI: `integration`, `ng test`).
2. Owner: kind — bump `newTag`, rebuild API + `movies-web`, `kubectl apply -k deploy/k8s/gateway`; two-browser check; nginx pod logs + `curl -skI https://127.0.0.1:8443/`.
3. Assistant: B6 (Grafana row + alerts + promtool tests), then plan for C (backup + PITR) for owner approval.
4. Owner: B7 drills; HOT/EXPLAIN numbers for `postgres.md`.
