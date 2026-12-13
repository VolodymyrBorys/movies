# UI (P13) — Angular app on the same origin as the API

_Technical source of truth for the browser UI (`web/`). Phase plan and checklist: `docs/learning/phases.md` → Phase 13 (closed). Conventions for code: `web/README.md`. Status: **closed with open items 2026-12-12** (owner). P13.0–P13.6 code + owner e2e; P13.7 proxy drill + route/int tests; P13.8 applied on kind, edge drill + e2e green._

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

## Serving in kind (P13.8 — applied 2026-12-12)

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
| Proxy drill (owner) | `scripts/p13-ui-drill.sh` | 2026-12-12 (owner, dev server :4200): **0 failed**, U1–U6 all PASS (SPA fallback, anonymous `/me` `{user:null}` + `no-store`, login + `__Host-sid` attributes, `/me` with session, CSRF: UI origin passes / foreign + missing `Origin` → 403 `CSRF_REJECTED`, foreign logout rejected + session survives, logout clears cookie + old token is no session). Earlier run: U3 401 `INVALID_CREDENTIALS` — `AUTH_PASSWORD` not set in the drill's shell (user `you@example.io` exists; not a placeholder); script fixed for macOS bash 3.2 (`71ae748`) |
| API changes Q2/Q4 | `npx vitest run src/routes/{auth,movies}.test.ts`, `npm run test:integration -- src/routes/movies.int.test.ts` | passed (owner, 2026-12-12; counts not recorded) |
| P13.8 gateway apply under load (owner) | `npm run k6:rollout` (100 req/s, 3 m, via `https://127.0.0.1:8443`) while `kubectl apply -k deploy/k8s/gateway` adds `movies-web` | 2026-12-12: 18001 requests, **0 failed** (`docs/perf/runs/2026-12-12T12-27-24-205Z-rollout.json`) — the P10 "5xx at a cluster-adding route apply" did not reproduce (one run) |
| P13.8 edge drill / e2e (owner) | `UI_URL=https://127.0.0.1:8443 INSECURE=1 bash scripts/p13-ui-drill.sh`, `UI_URL=… npm run e2e` | run 1: U1 + U7 (CSP, cache headers, hashed assets, 404 for missing asset, `/v1` + `/readyz` reach the API) PASS; U2/U3 404 `ROUTE_NOT_FOUND`, e2e 1 failed (`/v1/auth/me` 404) — kind ran API image `movies:p9.5` (pre-P12, no auth router; the P13.8 sequence rebuilt only `movies-web`). Fix: `newTag: p13.8` in `deploy/k8s/shared/kustomization.yaml`. Run 2 (API `movies:p13.8`, owner 2026-12-12): drill and e2e reported all passed (per-check output not recorded); e2e run in between failed only on missing `AUTH_*` in the shell → `afterAll` no longer masks that error (`0c80ec3`) |

## Open items

- P13.8: canary (`deploy/k8s/canary/`, same tag, applied separately) still on `p9.5` until re-applied; web pod resources unmeasured; rebuilding `movies-web` with the same tag needs `rollout restart`.
- CI job `web` (`npm ci` with the re-synced lockfile, UI image scan) not seen green on GitHub; `movies-web` trivy result and per-test e2e / edge-drill output not recorded.
- `web/e2e/` is not covered by ESLint (not in the lint project; `e2e:typecheck` + prettier only).
- P10 "5xx at a cluster-adding route apply": 0 failed in one run under `k6:rollout` — not reproduced, not explained.
- RAG answer screen (U1 later iteration); agent screen done 2026-12-13 (`/ask`, streaming — `docs/progress/agent.md` → "Ask streaming"), not yet in the kind `movies-web` image; `web/README.md` documents conventions only.
