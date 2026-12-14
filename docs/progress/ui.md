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

- **API layer (`core/api/`):** DTOs mirror the server (dates stay strings: JS Date drops microseconds); every failed `/v1` call → typed `ApiError {status, code, message, retryAfterSeconds}`; status 0 → `NETWORK_ERROR`, non-API body (proxy HTML) → `UNEXPECTED_RESPONSE`. `parseRetryAfter` accepts delay-seconds or an HTTP-date — an HTTP-date must contain letters: `Date.parse('-5')` / `('1.5')` are valid dates in JS (bug found by a test). Interceptor: 401 → clear session + `/login?returnUrl=` except `auth/me|login|logout`; 403 no redirect; **no automatic retries** in the interceptor (writes are non-idempotent/billable; 429 waits for `Retry-After`, caller decides) — the one exception is the status PATCH with an `Idempotency-Key` (P10.7 f, retried by the details page, not the interceptor).
- **Session (`core/auth/`):** `AuthStore` mirrors `/me` (undefined = unknown, null = anonymous); one shared `/me` request; API down → anonymous + visible `loadError`. Role rank as the server (admin ⊇ viewer). Guards `requireRole`, `guestOnly` are UX only — the API enforces. `safeReturnUrl` blocks open redirects: absolute URLs, `//host`, `/\host`, non-paths, `/login` loops. The UI never sees the token (`HttpOnly`).
- **List:** keyset "Load more" with the opaque cursor (no page numbers — that would need OFFSET); sort in the URL; a sort change cancels the in-flight request so a late page never lands in the wrong list; a failed "load more" keeps rows and retries the same cursor.
- **Edit (admin):** PATCH with `If-Match` of the shown version; Save disabled for an unchanged status (the API bumps `version` even for a no-op); PATCH returns only `{id,status,version}` — merged into the shown movie. **412 → latest version reloaded in place (GET reads the primary), conflict panel, user saves again or discards — never retried automatically** (that would be the lost update `If-Match` prevents). **P10.7 f (2026-12-13, owner: auto + button):** every PATCH carries `Idempotency-Key` (UUID), tied to one intended change = (movie, status, If-Match); uncertain outcomes (status 0, 5xx incl. 503 `RESOURCE_LOCKED` and 504) are retried automatically up to 2× with the same key, body and If-Match (backoff 500 ms ×2, cap 4 s, ±20 % jitter, `Retry-After` wins; `save-retry.ts`, `SAVE_RETRY_CONFIG`), then "Retry" resends the identical request; Save of the same change reuses the key, a new status or version gets a new key; definite answers (412/404/403/4xx) are never retried and drop the key; a reload drops it too. If an earlier attempt committed, the server replays its 200 (`Idempotent-Replayed: true`) — without the key the retry would have been a 412 against our own change. An in-flight PATCH is not cancelled on navigation (client-side cancel doesn't undo a write); its result is ignored for another movie.
- **Review:** POST only on click (billable; every POST counts against the limit, incl. a 200 replay). 200 = existing review, no polling; 202 → GET polling: backoff ×1.5 from 1 s, cap 8 s, ±20 % jitter (`review-poll.ts`, `REVIEW_POLL_CONFIG`); transient GET failures (0/5xx) retried up to 3 in a row; 404/4xx stop at once; give up after 120 s ("keeps running on the server"; "Check again" = GET only). Polling stops on destroy / movie change. "Generated for version N" when the movie changed since. **Live text (2026-12-13):** after the 202 the panel first follows `GET /v1/review-events/:id` (`core/api/review-events-api.ts`: HttpClient progress events + `SseParser`, which now returns `id:`; reconnects with `Last-Event-ID` after the server's 150 s cap); draft shown outside the `aria-live` region (no per-token announcements), reset on a new `attempt`, late text of an older attempt ignored; `done` (from the server's DB) replaces it; any stream failure (network, 5xx, `REVIEW_STREAM_BUSY`) → the polling above; `REVIEW_LIVE_TEXT` = kill switch (polling specs set it false). Same 120 s give-up as polling.
- **Styling/a11y:** semantic color tokens in `@theme` (`web/src/styles.css`); status as text, not color only; `aria-live` for async status, `role="alert"` for errors; template a11y lint rules are errors. Angular 22: OnPush is the default (lint forbids opting out to `Eager`).

## Serving in kind (P13.8 — applied 2026-12-12)

| # | Decision (owner-approved 2026-12-12) | Detail |
|---|---|---|
| D1a | Own image `movies-web` (`web/Dockerfile`) | Node build stage → `nginxinc/nginx-unprivileged:1.30.6-alpine-slim` (by digest; since 2026-12-14 the official `nginx:1.30.9-alpine-slim`, see `cloud.md` §7), UID 101, files root-owned in `/usr/share/movies-web`, `RUN nginx -t` in the build; `web/.dockerignore` allow-list |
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

## Board view (2026-12-14, PR #24)

`/movies?view=board` (toggle List/Board, `?sort=` kept for the list): `web/src/app/features/movies/movie-board.{ts,html}`. Server side and rank design: `docs/progress/postgres.md` → "Board rank".
- Three status columns, each `GET /v1/movies?status=<s>&sort=rank` with its own keyset "Load more" (page 20).
- CDK `cdkDropListGroup` drag & drop within and between columns; keyboard alternative: per-card `<select>` "Move…" (Up / Down / To <status>), because CDK drag is pointer-only.
- A move is optimistic and sends `{status, position: {aboveId, belowId}}` (neighbours as shown) + `If-Match: "<version>"` + a new `Idempotency-Key`, retried via `retryUncertainSave()` (`save-retry.ts`, same policy as the status edit). Success → card version updated. 409/412/404/403 → message + whole board reloaded from the server (no local undo: other cards may have changed). Uncertain after retries → "Retry" (same key) / "Reload board".
- One move at a time: dragging and the select are disabled while a move is in flight or its outcome unknown — the next drop must not name a neighbour whose new place the server hasn't confirmed.
- Viewers/anonymous: read-only (drop lists disabled, no select). CDK styles in global `src/styles.css` (strict CSP allows only that file).
- Verification: `movie-board.spec.ts` (10 tests) ran green in CI (PR #24, job `web`); assistant: `ngc` strictTemplates app + spec, eslint. Not verified: browser, Playwright scenario (none written), kind image.

## Live board (2026-12-14, plan approved by the owner: D1 viewer+, D2 `rank` in items, D3 keep the 1 s poll)

Other users' moves, edits and deletions appear on an open board without a reload.

```
movie write ──same tx──▶ cache_invalidation_outbox ──(handler, every API pod, poll 1 s)──▶
  invalidate list cache → XADD movies:board:events (snapshot | removed, MAXLEN ~10000)      [B1]
API pod: ONE XREAD BLOCK reader (own Redis connection) → hub → every open SSE stream          [B2]
GET /v1/board-events (viewer+, Envoy rule `events`, 160 s)  → UI applies by version            [B2, B4, B5]
```

| Step | Commit | What |
| --- | --- | --- |
| B1 | `3783e3f` | producer in `src/workers/cache-invalidation.ts` + `src/modules/movies/board-events.ts`; one snapshot query per batch (primary); cache invalidated before the append; failed append → outbox retry; non-uuid aggregate ids skipped, upper-case ids matched; `board_events_published_total{type}`, `board_event_lag_seconds` |
| B2 | `4f0c8ea` | `src/modules/movies/board-events-hub.ts` (fan-out, cursor, catch-up), `board-events.controller.ts` (SSE), route `src/routes/board-events.ts`; `board_sse_*` |
| B3 | `88942c5` | board items carry `rank` (text); board cache prefix `movies:v3:board:` |
| B4 | `fa8052b` | `/v1/board-events` in HTTPRoute rule `events` (+ canary-header mirror) |
| B5 | `7498ae7` | `web/src/app/core/api/board-events-api.ts`, `features/movies/board-live.ts`, board component + indicator |

**Decisions and why.**
- Outbox → Redis Stream, not `LISTEN/NOTIFY` (lost while disconnected, a PG connection per pod) or pub/sub after commit (lost on a crash between commit and publish, no resume).
- Snapshot + `version`, not deltas: delivery is at-least-once and events can be reordered (two handlers, retries, resume); the client drops an event older than the card it shows. Same version = our own move → refresh the rank in place, do not reorder.
- One blocking reader per process (fan-out in memory), not a poll per connection: Redis load does not grow with viewers. Own connection: a blocking XREAD on the shared client would stall it and trip its 100 ms timeout.
- No gap, no duplicate on (re)connect: `attach()` adds the subscriber and returns the hub cursor H in one synchronous step; the connection replays `(Last-Event-ID, H]` from the shared client, sends `ready` with id H, then live entries (> H).
- Gap detection (fixed 2026-12-14 after the first int-test run): reset `trimmed` iff `Last-Event-ID` < `recorded-first-entry-id` **and** `entries-added` > `length` (`XINFO STREAM`, Redis ≥ 7). The first design used `max-deleted-entry-id`, but Redis records only XDEL there — after an `XTRIM`/`MAXLEN` trim it stays `0-0`, so a client whose missed events were trimmed got `ready` and a **silent gap**. It also went unnoticed because node-redis returns `XINFO` as an object (the array-only parser threw, and a failed catch-up is reported as `trimmed`, which made the trimmed test pass by accident). The rule is exact for a client that saw `ready` on an empty stream (`0-0`: every removed entry came after it) and conservative otherwise (a client at exactly the last trimmed entry reloads without needing to). LAB: relies on never using XDEL on the stream.
- `reset` (client reloads) when resuming is impossible: trimmed, ahead (stream lost), > 1000 missed, reader reconnected (a crashed Redis may have lost entries — same reasoning as the list version bump, P4.5), `catchup_failed` (reading the missed entries failed; own reason since 2026-12-14 — reported as `trimmed` before, which hid both gap-detection bugs).
- Client: stream first, load on `ready` (a load before the stream opens would miss writes in between); events queue while a move saves / is uncertain or a column loads; rank compared as an exact decimal.
- Server closes each stream after 120 s ±10 % (< Envoy 160 s; jitter spreads reconnects after a rollout); heartbeat 15 s; 200 streams/process; a client with > 256 KiB unread is closed.

**Failure modes.** Redis down: streams stay open without events, the UI shows the board as last seen; after the reader reconnects every stream gets `reset` → reload. Handler lag (outbox backlog): events late — `board_event_lag_seconds`. Envoy/pod restart: client reconnects with `Last-Event-ID`, nothing lost unless trimmed. Two moves of one card inside one poll interval: two events with the same latest snapshot (harmless).

**LAB: simplified.** Per-process connection cap (replicas × 200 overall); `http_requests_total` counts a stream as one long request; no per-user stream limit; no presence/cursors.

**Verification.** Assistant: `tsc`, unit tests (hub incl. catch-up/gap/reset and the XINFO parser, B1 handler, event fields, route protection), web `ngc` app + spec, eslint, prettier; B6 promtool tests. Owner (2026-12-14): int tests `cache-invalidation`, `board-events`, `movies-board` + route tests green (after the two gap-detection fixes below), CI green (`integration`, promtool, `ng test`). **Not done yet:** two browsers in kind, Envoy apply of B4, Redis-restart and rollout drills, a fan-out run without competing consumers.

**Bugs found by the first int-test run (fixed in `7c80d2c`).** (1) node-redis 6 returns `XINFO STREAM` as an object; the array-only parser threw, and since a failed catch-up was reported as `trimmed`, every resume reset and the trimmed test passed by accident. (2) `max-deleted-entry-id` is set only by XDEL, never by the MAXLEN trim → a client whose missed events were trimmed would have got `ready` and a silent gap. Gap rule now: `Last-Event-ID` < `recorded-first-entry-id` and `entries-added` > `length`. A failed catch-up is its own reason `catchup_failed`.

**B7 fan-out drill, run 1 (owner, 2026-12-14, host API, `scripts/board-fanout-drill.ts`; summaries `docs/perf/runs/2026-12-14T11-36-24-537Z-board-fanout.json`, `…11-41-57-598Z-board-fanout-cap.json`).**

| | 199 streams × 60 writes (3 s apart, ~5.5 min) | 300 requested × 5 writes |
| --- | --- | --- |
| streams | 199 ready, 1 `BOARD_STREAM_BUSY` (one stream already open elsewhere, likely a browser tab) | 199 ready, 101 `BOARD_STREAM_BUSY` — per-process cap 200 holds |
| delivered | 39 writes to **all** 199 streams; **21 writes (1–18, 58–60) to none** | 5/5 to all |
| delivery p50 / p95 / max (from PATCH start) | 573 / 924 / 960 ms (delivered writes) | 99 / 145 / 146 ms |
| spread across 199 streams within one write | ≤ ~10 ms | ≤ ~5 ms |
| resets / reconnects / duplicates | `{}` / 400 (= 2 lifetime reconnects per stream) / 0 | `{}` / 0 / 0 |
| client event-loop lag max | 32.5 ms | 44.3 ms |

Findings:
- **Latency = the outbox poll phase, not fan-out.** Per write the delay rose ~25 ms per write (53 → 959 ms): writes every 3.0 s against a poll cycle of 1 s + batch time, so the phase drifts — a sawtooth over 0–1 s. Fan-out to 199 streams adds ≤ ~10 ms. Hypothesis "p95 ≤ 1.5 s" holds for delivered events.
- **Resume after the 120 s lifetime works live:** 400 reconnects with `Last-Event-ID` inside the delivered block, 0 resets, 0 duplicates — first live confirmation of the gap fix.
- **21 writes reached no stream (all-or-nothing per write, in contiguous blocks) — cause confirmed by run 2:** competing consumers of `cache_invalidation_outbox`. The kind API pods (`movies-api` ×2 on `board-rank.1`, built before B1, and the canary on `p9.5`) share the host PG/Redis and claim rows with `SKIP LOCKED`; the old handler marks the row done without `XADD`. Blocks = drifting poll phases deciding which process claims first. (The owner's Prometheus queries were inconclusive — evaluated at query time, not at the drill window; the host API does expose `board_events_published_total`.) Rule that follows: `docs/practices.md` §2.1 (owner decision, option A).

**B7 fan-out drill, run 2 (owner, 2026-12-14, host API only — kind API and canary scaled to 0; `docs/perf/runs/2026-12-14T11-54-24-505Z-board-fanout.json`).** 199 streams × 60 writes: **11 940/11 940 delivered**, 0 late/missing, 0 duplicates, resets `{}`, 199 lifetime reconnects. Delivery p50 617 / p95 923 / p99 994 / max 998 ms; the sawtooth wraps between writes 23 and 24 (998 → 39 ms) — the delay is the position inside the 1 s outbox poll, bounded by it. Spread across 199 streams within one write ≤ ~10 ms; client event-loop lag max 21.8 ms. Hypothesis "p95 ≤ 1.5 s, 0 missing" **holds**. Faster delivery would need a shorter poll (more idle queries on every API process) or a push from the write path (NOTIFY as a wake-up for the poll) — not needed at this target.

## Open items

- P13.8: canary (`deploy/k8s/canary/`, same tag, applied separately) still on `p9.5` until re-applied; web pod resources unmeasured; rebuilding `movies-web` with the same tag needs `rollout restart`.
- CI job `web` green on PR #24 (2026-12-14); UI image gate green with 4 nginx CVEs accepted until 2026-12-28 (`docs/progress/cloud.md` §7). Per-test e2e / edge-drill output not recorded.
- Board (2026-12-14): not seen in a browser; possible CSP violations from CDK drag-drop (it may inject `<style>` elements; `style-src 'self'`) — check the console in kind; no Playwright board scenario; after a reload columns show only their first page again.
- `web/e2e/` is not covered by ESLint (not in the lint project; `e2e:typecheck` + prettier only).
- P10 "5xx at a cluster-adding route apply": 0 failed in two runs under `k6:rollout` (P13.8; 2026-12-13 rule `events` → new cluster `rule/4`, 18001 requests) — not reproduced, not explained.
- RAG answer screen (U1 later iteration); agent screen done 2026-12-13 (`/ask`, streaming — `docs/progress/agent.md` → "Ask streaming"), not yet in the kind `movies-web` image; `web/README.md` documents conventions only.
