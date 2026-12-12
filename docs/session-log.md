# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-12 (session 35) · P13 Angular UI: P13.0–P13.6 done, P13.7 open, P13.8 written

Branch `p3-session-27-save`. **No commits this session** — everything is uncommitted: `web/` (new), `scripts/p13-ui-drill.sh`, `deploy/k8s/app/web.yaml`, `deploy/k8s/gateway/web-route.yaml` (new); modified API (`movies.repository.ts`, `movies.service.ts`, `auth.controller.ts`), route/int tests, P4/P12 drill scripts, `deploy/k8s/{app,gateway}/kustomization.yaml`, `http-route.yaml`, `network-policies.yaml`, `deploy.sh`, `ci.yml`, root `tsconfig.json`, docs. `.env.example` shows as modified in git (owner's change; unreadable in the sandbox, untouched).

### Completed
- P13.0 plan (U1–U8); P13.1 scaffold `web/` (Angular 22.3 zoneless, Tailwind 4, CDK, angular-eslint, Vitest); P13.2 API layer; P13.3 auth screens/guards; P13.4 list + details; P13.5 admin edit with 412 flow; P13.6 review polling; P13.7 Playwright e2e + proxy drill (drill not green yet); P13.8 kind serving written (not applied). Details: `docs/progress/ui.md`.
- API changes for the UI (owner-approved): list items gained `title` + cache key `movies:v2:list:*` (Q2); `/v1/auth/me` anonymous → `200 {user:null}` (Q4).

### Decisions (reasons in `docs/progress/ui.md`)
- PrimeNG dropped: commercial license key required for every Angular-22-compatible version (Q1 → option C, Tailwind + CDK).
- Strict CSP without `unsafe-inline` via `inlineCritical: false`; nginx image; own HTTPRoute `movies-web`; `/healthz`/`/readyz` stay with the API (D4a revised: drills check `$BASE_URL/readyz`).
- UI never auto-retries writes; 412 → reload + user decides; review POST only on click, GET polling with backoff + jitter.
- Playwright traces off (would record password/token); e2e uses one login (login limit 10/min per IP).

### Verification
- Assistant: `ng test` 95/95, `ng lint`, `prettier --check`, `ng build`, `npm run e2e:typecheck`, `playwright test --list` (both modes); root `npx tsc -p .`, `npm run k6:typecheck`, `npx vitest run src/modules/movies` 47, `src/modules/auth` 72; mutation checks per step (all non-equivalent mutants caught); `kubectl kustomize` app (22 objects) + gateway; `bash -n` on drills/`deploy.sh`; `p12-auth-drill.sh` `me()` parsing with a stubbed curl; hashed-asset regex against real `dist` names.
- Owner: `npm run e2e` (dev server) reported OK ("все ок", no per-test output); `/login?returnUrl=%2Faccount` redirect seen; `p13-ui-drill.sh` U1/U2 PASS, U3 401 because `AUTH_EMAIL=you@example.io` (placeholder).
- **Not verified:** route tests `src/routes/{auth,movies}.test.ts` and `movies.int.test.ts` (Q2/Q4 changes); `p12-auth-drill.sh` after the Q4 change; everything P13.8 (docker build, `nginx -t`, kubeconform, kind, Envoy, edge drill/e2e); CI job `web`.

### Known issues / blockers
- `web/package-lock.json` lacks `@playwright/test` → CI `npm ci` and `web/Dockerfile` fail until `cd web && npm install --ignore-scripts` (sandbox cannot write lockfiles).
- Sandbox: `~/.npm` has root-owned files (npm cache → `$TMPDIR`), `ng` needs `HOME=$TMPDIR/…` (`~/.angular-config.json` unreadable), no ports/docker/kube; empty `web/.vscode/`, `web/.claude/` dirs left (harmless).
- Owner runs commands with `!` → each in a separate shell: `export`/`read -rs` don't carry over — run drills/e2e in one terminal window.
- Carried: P12 open items (`auth.md`), P1–P11 open items (`phases.md`), P10 unexplained 5xx at a cluster-adding route apply (relevant for P13.8), `*.tfplan` to delete (owner).

### CLAUDE.md "Current state" — proposed update (pending owner approval)
- Movies API bullet: "`GET /v1/movies` items `{id, title, status, version}` (P13 Q2); list cache key `movies:v2:list:*`".
- P12 bullet: "`GET /v1/auth/me` → 200 `{user}` or 200 `{user:null}` (P13 Q4); protected routes 401".
- New P13 bullet: "`web/` Angular 22 UI (own lockfile, `cd web && npm test|run lint|run e2e`; root `tsconfig.json` excludes `web`); dev server :4200 proxies `/v1`; kind: nginx image `movies-web` + HTTPRoute `movies-web` (P13.8, not applied); details `docs/progress/ui.md`".
- Current phase line: "P13 Angular UI in progress".

### Next steps
1. Owner: `cd web && npm install --ignore-scripts`; approve/apply the CLAUDE.md proposal; commit.
2. Owner: P13.7 — `scripts/p13-ui-drill.sh` with a real `AUTH_EMAIL`; `npx vitest run src/routes/auth.test.ts src/routes/movies.test.ts`; `npm run test:integration -- src/routes/movies.int.test.ts`.
3. Owner: P13.8 sequence in `current-phase.md` → Blockers 3 (build + trivy, kind load, `deploy.sh`, gateway apply under k6, edge drill, edge e2e); assistant records results in `ui.md`, then P13 closure.
