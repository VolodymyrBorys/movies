# UI (P13) — Angular app on the same origin as the API

_Technical source of truth for the browser UI (`web/`). Phase plan and checklist: `docs/learning/current-phase.md` (while P13 is active). Conventions for code: `web/README.md`. Status (2026-12-12): P13.0–P13.6 done (code + owner's e2e run), P13.7 in progress, P13.8 written, not applied._

## Decisions (owner, 2026-12-12)

| # | Decision | Why / alternatives rejected |
|---|---|---|
| U1 | Scope v1: login/logout/`me`, movie list + details, admin status edit (`If-Match`), review request + polling | Each screen exercises an existing API contract (keyset cursor, ETag/412, 202 + poll, 401/429). RAG answer / agent screens later |
| U2 | `web/` in this repo, own `package.json`/lockfile/toolchain; root `tsconfig.json` excludes `web` | Root deps untouched; root `tsc` would otherwise type-check Angular sources |
| U3/U8 | Angular 22.3 (standalone, zoneless, no SSR, Vitest 5, TS 6.0) + Tailwind CSS 4 + `@angular/cdk`; no component library; angular-eslint 22 (type-aware) | **PrimeNG dropped (Q1):** every version compatible with Angular 22 (≥ 20.x) is commercial "PrimeUI" — license key required, red "Invalid PrimeUI license" banner otherwise, terms forbid removing the mechanism. Rejected: Community key (registration, annual renewal, key in the bundle), Angular Material |
| U4 | Host: dev server `:4200`, proxy `/v1` → `:3000` (`web/proxy.conf.json`) | Same origin for the browser; `http://localhost:4200` is in the default `AUTH_ALLOWED_ORIGINS`. The proxy forwards `Origin` unchanged — `changeOrigin` only rewrites `Host` |
| U5 | kind: nginx image behind Envoy on `https://127.0.0.1:8443` (P13.8, D1a–D4a below) | Envoy is the edge (TLS, routing, timeouts, metrics) and cannot serve files; nginx is the origin. Production alternative: static files in object storage behind a CDN |
| U7 | Learning objective: browser security in practice, optimistic concurrency in a UI, polling an async job | — |
| Q2 | API change: `GET /v1/movies` items gained `title`; list cache key schema `movies:v1:list:*` → `movies:v2:list:*` | Without `title` the list needed N detail calls. New key prefix: during a rolling deploy an old pod would fill the current list version with title-less pages served by new pods for a TTL; old keys expire ≤ 75 s |
| Q4 | API change: `GET /v1/auth/me` without a session → `200 {data:{user:null}}` (was 401) | "Who am I?" has an answer for anonymous callers; the 401 logged a network error in every browser console. Protected routes still 401 (`docs/progress/auth.md`) |

## Mechanism (`web/src/app/`)

- **API layer (`core/api/`):** DTOs mirror the server (dates stay strings: JS Date drops microseconds); every failed `/v1` call → typed `ApiError {status, code, message, retryAfterSeconds}`; status 0 → `NETWORK_ERROR`, non-API body (proxy HTML) → `UNEXPECTED_RESPONSE`. `parseRetryAfter` accepts delay-seconds or an HTTP-date — an HTTP-date must contain letters: `Date.parse('-5')` / `('1.5')` are valid dates in JS (bug found by a test). Interceptor: 401 → clear session + `/login?returnUrl=` except `auth/me|login|logout`; 403 no redirect; **no automatic retries** (writes are non-idempotent/billable; 429 waits for `Retry-After`, caller decides).
- **Session (`core/auth/`):** `AuthStore` mirrors `/me` (undefined = unknown, null = anonymous); one shared `/me` request; API down → anonymous + visible `loadError`. Role rank as the server (admin ⊇ viewer). Guards `requireRole`, `guestOnly` are UX only — the API enforces. `safeReturnUrl` blocks open redirects: absolute URLs, `//host`, `/\host`, non-paths, `/login` loops. The UI never sees the token (`HttpOnly`).
- **List:** keyset "Load more" with the opaque cursor (no page numbers — that would need OFFSET); sort in the URL; a sort change cancels the in-flight request so a late page never lands in the wrong list; a failed "load more" keeps rows and retries the same cursor.
- **Edit (admin):** PATCH with `If-Match` of the shown version; Save disabled for an unchanged status (the API bumps `version` even for a no-op); PATCH returns only `{id,status,version}` — merged into the shown movie. **412 → latest version reloaded in place (GET reads the primary), conflict panel, user saves again or discards — never retried automatically** (that would be the lost update `If-Match` prevents). Network/5xx on PATCH: "reload to see whether it was applied" (it may have committed). An in-flight PATCH is not cancelled on navigation (client-side cancel doesn't undo a write); its result is ignored for another movie.
- **Review:** POST only on click (billable; every POST counts against the limit, incl. a 200 replay). 200 = existing review, no polling; 202 → GET polling: backoff ×1.5 from 1 s, cap 8 s, ±20 % jitter (`review-poll.ts`, `REVIEW_POLL_CONFIG`); transient GET failures (0/5xx) retried up to 3 in a row; 404/4xx stop at once; give up after 120 s ("keeps running on the server"; "Check again" = GET only). Polling stops on destroy / movie change. "Generated for version N" when the movie changed since.
- **Styling/a11y:** semantic color tokens in `@theme` (`web/src/styles.css`); status as text, not color only; `aria-live` for async status, `role="alert"` for errors; template a11y lint rules are errors. Angular 22: OnPush is the default (lint forbids opting out to `Eager`).

## Serving in kind (P13.8 — written, not applied)

| # | Decision (owner-approved 2026-12-12) | Detail |
|---|---|---|
| D1a | Own image `movies-web` (`web/Dockerfile`) | Node build stage → `nginxinc/nginx-unprivileged:1.30.6-alpine-slim` (by digest), UID 101, files root-owned in `/usr/share/movies-web`, `RUN nginx -t` in the build; `web/.dockerignore` allow-list |
| D2a | Manifests in `deploy/k8s/app/web.yaml` (applied by `deploy.sh`) | Deployment ×2 (spread), Service :8080, PDB; restricted securityContext, read-only root + `/tmp` emptyDir; requests 10m/16Mi, limit 64Mi (hypothesis); `preStop sleep 5` (Envoy EDS lag) + nginx graceful quit; probes `/ui-healthz`. NetworkPolicy `web-ingress`: Envoy pods only, :8080; egress DNS only. prometheus-agent unchanged (keep-regex excludes `web`) — UI traffic is measured at the edge |
| D3a | Strict CSP without `unsafe-inline` (`web/nginx/security-headers.conf`) | `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` + nosniff, `Referrer-Policy: no-referrer`, COOP, Permissions-Policy. Possible because `angular.json` production sets `inlineCritical: false` — the critical-CSS loader was the only inline script (cost: one 8 KB render-blocking CSS). Headers are included in every location (nginx drops inherited `add_header` in a location with its own). No HSTS (`LAB:` local CA on 127.0.0.1; production sets it at the edge) |
| — | Cache | Hashed assets `public, max-age=31536000, immutable`; a missing hashed asset is a real 404, never `index.html` (an old shell after a deploy would get HTML as JS); `index.html` `no-cache`; `/v1/` at nginx → 404 (never HTML-200 for an API path) |
| D4a (revised) | Routing | Own HTTPRoute `movies-web` (`deploy/k8s/gateway/web-route.yaml`, PathPrefix `/`) instead of a 5th rule of `movies-api` — keeps `rule/0…3` cluster names. `movies-api` rule `default` now matches PathPrefix `/v1` + Exact `/healthz`, `/readyz` (two routes on `/` would conflict, resolved by creation time). Probes stay with the API: drills check `$BASE_URL/readyz` and would get `index.html` 200 via the UI |

CI (`.github/workflows/ci.yml`): job `web` (`npm ci --ignore-scripts` → lint → unit tests → build → `e2e:typecheck`); job `image` also builds + trivy-scans `movies-web:ci` (report only).

## Verification

| What | Command | Result |
|---|---|---|
| Unit tests (assistant) | `cd web && npx ng test --watch=false` | 95/95 (15 files); real timers with tiny delays (fake timers stall zoneless `whenStable`); one flaky test found (review timeout cancels a GET between `match` and `flush`), fixed in the test, 21 runs green after |
| Mutation checks (assistant) | sed-mutate + rerun, per step | P13.2 4/4, P13.3 6/6, P13.4 6 + 2 equivalent, P13.5 8/8, P13.6 11 + 1 equivalent caught |
| Lint / format / build (assistant) | `npm run lint`, `prettier --check`, `ng build` | green; main 270 kB (73 kB gzip), pages lazy |
| e2e (owner, dev server) | `cd web && npm run e2e` (`web/e2e/ui.spec.ts`, 6 tests) | reported OK 2026-12-12 (per-test output not recorded) |
| Proxy drill (owner) | `scripts/p13-ui-drill.sh` | U1/U2 PASS; U3 login 401 — placeholder `AUTH_EMAIL=you@example.io` used; re-run pending |
| API changes Q2/Q4 | `npx vitest run src/routes/{auth,movies}.test.ts`, `npm run test:integration -- src/routes/movies.int.test.ts` | **not run** (sandbox: ports/DB) — owner |
| P13.8 | docker build, `k8s:validate`, kind apply, edge drill, e2e via edge | **not run** (sandbox: no docker/kube; kubeconform schemas, `nginx -t` blocked) |

## Open items

- Lockfile: `web/package-lock.json` lacks `@playwright/test` → `npm ci` (CI job `web`, `web/Dockerfile`) fails until the owner runs `cd web && npm install --ignore-scripts`.
- P13.8 apply under k6 (the P10 open item: unexplained 5xx at a cluster-adding route apply); web pod resources unmeasured; rebuilding `movies-web` with the same tag needs `rollout restart`.
- RAG answer / agent screens (U1 later iteration); `web/README.md` documents conventions only.
