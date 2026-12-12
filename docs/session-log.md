# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-12 (session 36) · P13.7 + P13.8 done, P13 Angular UI closed with open items

Branch `p3-session-27-save`. Commits this session: `18d9023` (CLAUDE.md P13 state + `web` lockfile re-sync with `@playwright/test`, owner ran `npm install`), `71ae748` (`p13-ui-drill.sh` under macOS bash 3.2), `8772438` (API image tag `p13.8`, P13.7 docs, k6 rollout summary), `0c80ec3` (e2e `afterAll`), `a600221` (P13.8 docs), `b4e53d1` (P13 closure + this save), plus a follow-up save commit (archive separator). Not pushed (6+ commits ahead of `origin`). `.env.example` is the owner's uncommitted change (unreadable in the sandbox, untouched).

### Completed
- P13.7 (owner): route tests `src/routes/{auth,movies}.test.ts` + `movies.int.test.ts` passed; proxy drill `scripts/p13-ui-drill.sh` 0 failed (U1–U6).
- P13.8 (owner): `movies-web` built + loaded, `deploy.sh`, gateway apply under `npm run k6:rollout` (18001 req, 0 failed); edge drill (U1–U7) + e2e green after the API image fix.
- P13 closed with open items: `phases.md` → Phase 13, roadmap, `implementation-status.md`, `ui.md`, `CLAUDE.md`; `current-phase.md` now lists candidates for the next phase.

### Decisions (owner-approved)
- API image tag for kind `p9.5` → `p13.8` (`deploy/k8s/shared/kustomization.yaml`); rule recorded in `CLAUDE.md`: bump the tag + rebuild + `kind load` on every API change.
- P13 closed with open items (`phases.md` → Phase 13); next phase not chosen yet.

### Findings
- kind ran API image `movies:p9.5` (pre-P12, no auth router) → `/v1/auth/*` 404 `ROUTE_NOT_FOUND` on the edge; the P13.8 sequence had rebuilt only `movies-web`. Fix: `newTag: p13.8` in `deploy/k8s/shared/kustomization.yaml`; canary still on `p9.5`.
- Drill failures were environment, not code: macOS `/bin/bash` 3.2 + `set -u` treats an empty array as unbound (fixed with `${a[@]+"${a[@]}"}`); 401 `INVALID_CREDENTIALS` = `AUTH_PASSWORD` not exported in the drill's shell (`you@example.io` is a real admin user — session 35 wrongly called it a placeholder).
- `npm run users:create` without `-- <email>` prints usage and creates nothing; via `!` stdin is not a TTY (no password prompt).

### Verification
- Assistant: `kubectl kustomize deploy/k8s/app` (api/worker `movies:p13.8`), `bash -n` + bash 3.2 check of the array fix, `web` `e2e:typecheck` + prettier.
- Owner: everything listed under Completed (per-check outputs of the edge run and the trivy result not recorded).
- Not verified: CI job `web` on GitHub; other drill scripts with empty arrays under bash 3.2 (`p3-lock-drill.sh`, `p3-replica-lag-drill.sh`, `p10-6-*.sh` — not checked).

### Known issues / carried over
- P13 open items: `docs/progress/ui.md` → "Open items" (canary on `p9.5`, CI job `web` unseen, web pod resources, `web/e2e/` without ESLint, RAG/agent screens).
- Carried: P12 open items (`auth.md`), P1–P11 open items (`phases.md`), P10 5xx at a cluster-adding route apply (0 failed in one run, unexplained), `*.tfplan` to delete (owner).
- Sandbox: `~/.npm` has root-owned files (use `npm_config_cache=$TMPDIR/…`), `ng` needs `HOME=$TMPDIR/…`; no ports/docker/kube. Owner's `!` commands run in separate shells — run drills/e2e with `AUTH_*` in one terminal.

### Next steps
1. Owner: `git push`.
2. Owner: choose the next item from `docs/learning/current-phase.md` (P8 adversarial re-run, P9 HPA timeline, P10 write idempotency, P11 destroy runbook + trivy gate); live drills last.
