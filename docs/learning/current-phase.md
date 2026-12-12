# Current phase: P13 Angular UI

_Read at session start. Chosen by the owner 2026-12-12 (order: P12 Auth → P13 Angular UI → selected open items → all live drills at the very end). Previous: P12 Auth closed 2026-12-12 (`phases.md` → Phase 12, `docs/progress/auth.md`)._

Plan approved by the owner 2026-12-12 (session 35). **Technical details, decisions with reasons, verification: `docs/progress/ui.md`.** Code conventions: `web/README.md`.

## Decisions (owner, 2026-12-12) — one line each, reasons in `ui.md`

- **U1** scope v1: login/logout/`me`, list + details, admin status edit (`If-Match`), review request + polling; RAG/agent screens later.
- **U2** `web/` with its own package.json/lockfile; root `tsconfig.json` excludes `web`.
- **U3/U8** Angular 22.3 (standalone, zoneless) + Tailwind 4 + `@angular/cdk`, angular-eslint, Vitest; **no PrimeNG** (Q1: commercial license key) — option C.
- **U4** host: dev server `:4200` + proxy `/v1` → `:3000` (proxy forwards `Origin` unchanged).
- **U5** kind: nginx image behind Envoy, same origin `https://127.0.0.1:8443` (P13.8: D1a image, D2a `deploy/k8s/app`, D3a strict CSP, D4a revised — `/healthz`/`/readyz` stay with the API).
- **U6** unit tests in the sandbox; e2e (Playwright, owner-approved) and drills run by the owner.
- **U7** learning objective: browser security in practice, optimistic concurrency in a UI, async job polling.
- **Q2** API: list items gained `title`; list cache key `movies:v2:list:*`.
- **Q4** API: `GET /v1/auth/me` anonymous → `200 {user:null}` (was 401).

## Facts from P12 the UI must respect

- No BFF (A5): the browser calls `/v1/*` on the same origin (dev proxy on the host, Envoy in kind).
- Session = `__Host-sid` (`HttpOnly; Secure; SameSite=Strict`); the UI never reads it; `/v1/auth/me` says who is logged in.
- State-changing requests need an allowed `Origin` (browsers send it); no CSRF token.
- Roles: movie writes admin; review/RAG/agent viewer+; reads public. Users only via `npm run users:create`.
- Errors `{ error: { code, message } }`; 429 + `Retry-After`; dates RFC 3339 with µs; `ETag`/`If-Match` (412).

## Steps

- [x] **P13.0** plan + approvals (2026-12-12)
- [x] **P13.1** scaffold `web/`, dev proxy, root tsconfig exclude, Tailwind + CDK, angular-eslint (lockfile re-sync for later deps: owner, see Blockers)
- [x] **P13.2** API layer: typed client, `ApiError`, interceptor (401 → login, no auto-retries)
- [x] **P13.3** auth: `AuthStore`, guards, `safeReturnUrl`, login page, header (owner: redirect checked; e2e OK)
- [x] **P13.4** list (keyset "Load more", sort in URL) + details (owner e2e OK; Q2 API change)
- [x] **P13.5** admin edit with `If-Match` / 412 conflict flow (owner e2e OK, two tabs)
- [x] **P13.6** review request + GET polling with backoff/jitter (owner e2e OK)
- [x] **P13.7** e2e + browser-security checks (owner, 2026-12-12) — Playwright `web/e2e/ui.spec.ts` OK; `scripts/p13-ui-drill.sh` 0 failed (U1–U6); route tests `src/routes/{auth,movies}.test.ts` + int test `movies.int.test.ts` passed
- [x] **P13.8** static build behind Envoy in kind — files written (CI job `web` + UI image scan, `web/Dockerfile`, `web/nginx/`, `deploy/k8s/app/web.yaml`, NetworkPolicy `web-ingress`, HTTPRoute `movies-web`, `movies-api` default → `/v1` + probes, `deploy.sh`, drill + Playwright edge mode); applied on kind 2026-12-12 (owner): gateway apply under `k6:rollout` 0 failed, edge drill + e2e green after API image tag `p13.8` (kind had run pre-P12 `p9.5`)
- [ ] closure: roadmap status, `phases.md`, `CLAUDE.md` "Current state" (update proposed in `docs/session-log.md`, pending owner)

## Blockers / owner actions

1. ~~lockfile re-sync~~ done (`18d9023`). ~~P13.7~~ done 2026-12-12.
2. ~~P13.8~~ done 2026-12-12 (repeatable sequence; also rebuild the API image when its tag in `shared/kustomization.yaml` changes: `docker build -t movies:<tag> .` + `kind load docker-image movies:<tag> --name movies`): `npm run k8s:validate` → `docker build -t movies-web web` + trivy → `kind load docker-image movies-web --name movies` → `deploy/k8s/deploy.sh` → `kubectl --context kind-movies apply -k deploy/k8s/gateway` **under `npm run k6:rollout`** (P10 open item: 5xx at a cluster-adding route apply) → `UI_URL=https://127.0.0.1:8443 INSECURE=1 bash scripts/p13-ui-drill.sh` → `cd web && UI_URL=https://127.0.0.1:8443 npm run e2e`.

**Next task:** P13 closure (roadmap status, `phases.md`, `CLAUDE.md` "Current state") — pending owner approval.
