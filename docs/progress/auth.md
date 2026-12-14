# Auth (P12) — sessions, roles, threat model

_Technical source of truth for authentication and authorization. Phase plan and checklist: `docs/learning/current-phase.md` (while P12 is active). Status: **P12 closed 2026-12-12 (owner): P12.0–P12.7 done, live drill green; open items below.**_

## Decisions (owner, 2026-12-12)

| # | Decision | Alternatives rejected |
|---|---|---|
| A1 | Own server-side sessions (cookie → `app_sessions` row), not an IdP | OIDC/Keycloak (possible later: replaces only the credential check; session/CSRF/RBAC layer stays), self-issued JWT (revocation, tokens in the browser) |
| A5 | **No BFF** (owner, 2026-12-12): no separate backend-for-frontend service; the Movies API itself issues and checks the session cookie, the Angular UI (P13) calls `/v1/*` directly on the same origin (Envoy in kind, dev-server proxy on the host) | BFF service between UI and API (extra hop and deployable without a need: there are no third-party tokens to hide from the browser) |
| A2 | Roles `admin` / `viewer`; reads stay public | everything behind login (breaks k6/MCP, needs machine auth); per-resource ownership (not needed yet) |
| A3 | Users created by CLI (`npm run users:*`), no public registration | open registration (enumeration, account spam, email verification) |
| A4 | Sessions in PostgreSQL (primary) | Redis (crash/RDB restore loses or resurrects sessions — the P4.5 class; Redis is cache + limiter); PG + Redis cache (no measured need) |

## Access matrix (implemented P12.4)

| Access | Endpoints |
|---|---|
| public | `GET /v1/movies`, `GET /v1/movies/:id`, `GET /v1/review-jobs/:id`, `POST /v1/knowledge-base/search`, `/healthz`, `/readyz`, `/v1/metrics`, `POST /v1/auth/login`, `GET /v1/auth/me` (since P13 Q4, 2026-12-12: anonymous → 200 `{user:null}`) |
| `viewer` or `admin` | `POST /v1/movies/:id/review`, `POST /v1/rag/answer`, `POST /v1/agent/ask`, `POST /v1/auth/logout` |
| `admin` | `POST /v1/movies`, `PATCH /v1/movies/:id`, `DELETE /v1/movies/:id` |

Unchanged: MCP server (stdio, in-process, read-only tools) and CLIs (`ingest:documents`, `agent-ask`) do not go through HTTP — trust = local shell access. `/v1/metrics` stays public on the API port (`LAB:` production would scrape on a separate port or behind a NetworkPolicy — in kind only `prometheus-agent` and Envoy reach the api pods, P10.1).

## Threat model

### Assets
1. Write access to `movies` (data integrity; every write bumps `version`/ETag and invalidates the cache).
2. Billable / expensive endpoints (review generation, RAG answer, agent) — cost and capacity; today bounded only by the per-IP limiter (P7.5).
3. Credentials (password hashes) and live sessions.
4. Availability of the API event loop and the libuv threadpool (scrypt runs there).

### Actors
- **Anonymous internet client** — can reach every public route, can send arbitrary headers.
- **Malicious website** visited by a logged-in user (cross-site requests carrying the user's cookie).
- **Authenticated `viewer`** trying to act as `admin`.
- **Read access to a DB dump / backup** (not write access).
- **Operator with shell access** — trusted (runs the CLI, reads logs).

### Threats → mitigations

| # | Threat | Mitigation | Proof (P12.7) |
|---|---|---|---|
| T1 | Online password guessing / credential stuffing | `rateLimit("auth_login")` per-IP + global (existing Lua token bucket, fail-closed); slow hash | k6 / curl burst → 429 + `Retry-After` |
| T2 | Account lockout as DoS | no per-account lockout (deliberate); per-IP + global only | — (decision) |
| T3 | User enumeration (response body/status, timing) | same 401 `INVALID_CREDENTIALS` for unknown email, wrong password, disabled user; unknown email still runs scrypt against a dummy hash | timing measured: known vs unknown email, p50/p95 within noise |
| T4 | Offline cracking after a DB dump | scrypt (memory-hard), per-user random salt, params in the hash string (upgradable on login) | unit test: format, verify, param upgrade |
| T5 | Session theft from a DB dump | DB stores `sha256(token)` only; the 256-bit token exists only in the cookie | test: row holds 32-byte hash ≠ token |
| T6 | Session theft via XSS (future Angular UI) | cookie `HttpOnly`; token never in JS-readable storage; CSP from `helmet` | header test |
| T7 | Session theft on the wire | `Secure`; HTTPS at Envoy (P10.3). `LAB:` host dev is plain HTTP — browsers accept `Secure` on `localhost`, curl/k6 ignore it | — |
| T8 | Session fixation | new token on every login; a token presented at login is never reused | test: old cookie → 401 after re-login |
| T9 | CSRF (malicious site triggers POST/PATCH/DELETE with the user's cookie) | `SameSite=Strict` + `Origin` check on state-changing methods (allow-list `AUTH_ALLOWED_ORIGINS`; missing `Origin` on a cookie-authenticated unsafe request → reject) | test: foreign/missing `Origin` → 403 `CSRF_REJECTED` |
| T10 | Privilege escalation viewer → admin | role read from the DB on every request (not from the cookie); `requireRole` on each protected route; route tests per matrix row | route tests: viewer → 403 on movie writes |
| T11 | Stolen/abandoned session stays valid | idle timeout + absolute timeout; logout deletes the row; `users:disable` / `users:set-password` delete all the user's sessions in the same transaction; auth query also checks `disabled_at IS NULL` | test: disable → next request 401 |
| T12 | Login storm exhausts the threadpool / memory (scrypt) | login limiter bounds rate; scrypt memory chosen to fit the pod limit (see below) | k6 login storm: latency of other routes, RSS |
| T13 | Secrets in logs | `cookie` / `set-cookie` already redacted (`logger.ts`); passwords never logged; logs carry `userId`, never email or token | log assertion test |
| T14 | Cookie scope abuse (subdomain sets/overrides cookie) | `__Host-` prefix (requires `Secure`, `Path=/`, no `Domain`) | header test |

### Out of scope (stated, not mitigated)
- MFA, password reset by email, account self-service, OAuth/OIDC (possible later step, A1).
- Per-account anomaly detection, IP reputation, CAPTCHA.
- Breached-password check (HIBP) — `LAB:` production would add it at `users:create`/`set-password`.
- Compromised operator / DB write access.
- Behind Envoy (kind) `req.ip` is Envoy's address (no `trust proxy`): per-IP login bucket degenerates to one shared bucket there. Open item, not fixed in P12.
- Multi-replica session cache: none needed (PG is the shared store).

## Mechanism (implemented, P12.2–P12.6)

- **Password hash (P12.2, `src/modules/auth/password.ts`):** `crypto.scrypt` (`node:crypto`, no dependency), string `$scrypt$ln=15,r=8,p=3$<salt>$<key>` (base64url, no padding; 16-byte salt, 32-byte key); verify with `crypto.timingSafeEqual` using the params stored in the hash; `needsRehash` → upgrade on login (P12.3). Passwords NFKC-normalized before hashing. Policy for new passwords only: 12–256 code points (`LAB:` minimum is a policy value from memory of NIST SP 800-63B, not re-checked). Params read from the DB are bounded (ln ≤ 20, r ≤ 32, p ≤ 16) so a tampered row cannot make one login allocate gigabytes.
  - Params: OWASP Password Storage Cheat Sheet (checked 2026-12-12) lists N=2^17 r=8 p=1 (128 MiB) and equivalents N=2^16/p=2, **N=2^15/p=3 (32 MiB)**, N=2^14/p=5, N=2^13/p=10 ("similar minimal level of defense", trade-off parallelism vs RAM). Chosen 2^15/p=3: × 4 libuv threads = 128 MiB vs 512 MiB for 2^17 (api pod limit 256 Mi). OWASP prefers Argon2id; scrypt chosen because it is in `node:crypto` (Argon2 needs a native dependency).
  - Finding: Node's default `maxmem` (32 MiB) rejects N=2^15, r=8 (`ERR_CRYPTO_INVALID_SCRYPT_PARAMS`, OpenSSL needs 128·r·(N+p+2) bytes) — `maxmem` set explicitly to 2× the requirement; a unit test fails without it.
  - Measured (assistant, laptop, sandbox, 2026-12-12): one hash ≈ 195 ms (p50 of 10, max 202 ms); 8 concurrent → 405 ms wall, i.e. two waves of 4 on the libuv threadpool (`UV_THREADPOOL_SIZE` default 4); RSS 142 MiB in a bare process. Consequence for P12.3/P12.7: login throughput per process ≈ 4 / 0.195 s ≈ 20 logins/s, and logins queue other threadpool users (`dns.lookup`, `fs`, other crypto) — the login limiter must stay well below that.
- **Users CLI (P12.2, `scripts/users.ts`):** `npm run users:create -- <email> [--role admin|viewer]`, `users:set-password -- <email>`, `users:disable -- <email>`; password never an argument — prompted twice without echo on a TTY, else read from stdin; validation and hashing before connecting to PG. `set-password` and `disable` delete all of the user's sessions in the same transaction (`users.repository.ts`); `disable` is idempotent (first `disabled_at` kept).
  - Race for P12.3: `UPDATE app_users` takes FOR NO KEY UPDATE, which does not conflict with the FOR KEY SHARE lock of the FK check when a session is inserted → a login that read the user before `disable` commits could insert a session after its DELETE. P12.3: the login INSERT locks the user row `FOR SHARE` and re-checks `disabled_at IS NULL` (and the password hash), and every authenticated request re-checks `disabled_at`.
- **Session token (P12.3, `session-token.ts`):** `crypto.randomBytes(32)` → base64url (43 chars) in cookie `__Host-sid`; DB key `sha256(token)` (no pepper needed: the token is random, not guessable). Cookie header parsed by hand; a malformed value or the cookie name twice (could be planted) = no session, no DB lookup.
- **Cookie:** `__Host-sid=<token>; Max-Age=<absolute TTL>; Path=/; Secure; HttpOnly; SameSite=Strict`; logout and a stale cookie on `/me` → same attributes with `Max-Age=0`.
- **Config (`src/config/auth.ts`, fail-fast):** `SESSION_IDLE_TTL_SECONDS` 1800, `SESSION_ABSOLUTE_TTL_SECONDS` 43200, `SESSION_TOUCH_INTERVAL_SECONDS` 60 (touch < idle ≤ absolute). Login limiter route `auth_login`: `RATE_LIMIT_LOGIN_PER_IP_PER_MIN` 10, `RATE_LIMIT_LOGIN_GLOBAL_PER_MIN` 300 (= 5/s, well below the ~20 hashes/s measured in P12.2). All guesses (`LAB:`).
- **Login (`auth.service.ts`):** normalize email → `findForLogin` (primary) → one scrypt verification on every path (unknown email → `DUMMY_PASSWORD_HASH`, a committed hash of a discarded random password with the current params; disabled user → verified anyway, then refused) → `needsRehash` upgrade (conditional UPDATE on the old hash) → new token every login (fixation, T8) → `createSession`. Every failure = 401 `INVALID_CREDENTIALS` "Invalid email or password"; the reason (`unknown_user|wrong_password|disabled|changed_during_login|broken_hash`) only in the log, with `userId` when known, never the email.
- **Session creation vs disable/set-password race (proved in `sessions.repository.int.test.ts`):** `INSERT … SELECT … FROM app_users u WHERE disabled_at IS NULL AND password_hash = <verified> FOR SHARE OF u` — FOR SHARE conflicts with the CLI's FOR NO KEY UPDATE, so the INSERT waits for the disable to commit and then inserts nothing (READ COMMITTED re-evaluation). Counter-proof test: the same INSERT without the lock does not wait and leaves a session for a disabled user. Side effect: a login can wait up to `PG_LOCK_TIMEOUT_MS` (500 ms) behind a CLI transaction → 503 `RESOURCE_LOCKED` (existing mapping).
- **Expiry and touch (`findActiveSession`):** one statement (data-modifying CTE) on the primary, DB clock: valid iff `expires_at > now()` (absolute), `last_seen_at > now() − idle`, user not disabled; `last_seen_at` written only if older than the touch interval (≤ 1 write per session per minute). Effective idle timeout: idle − touch … idle. A rejected session is never touched back to life. Role read from the DB on every request (T10).
- **Endpoints (`src/routes/auth.ts`):** `POST /v1/auth/login` (body `{email, password}` strict, shape only → limiter → service; 200 `{data:{user}}` + Set-Cookie), `POST /v1/auth/logout` (204 always, deletes the row, clears the cookie), `GET /v1/auth/me` (200 `{data:{user}}`; no valid session → 200 `{data:{user:null}}`, stale cookie cleared — was 401 `UNAUTHENTICATED` until P13 Q4, 2026-12-12: an anonymous page view logged a network error in every browser). All `Cache-Control: no-store`.
- **Route protection (P12.4, `auth.middleware.ts`):** `protect(role)` = `requireSameOrigin("required")` → `requireRole(role)`, mounted per the access matrix BEFORE validation, the rate limiter and storage (an anonymous client learns nothing about the schema; a cross-origin request never reaches the DB). Role rank admin ⊇ viewer. 401 `UNAUTHENTICATED` (stale cookie cleared), 403 `FORBIDDEN`. The user goes to `res.locals.authUser`; the access log line carries `userId` (pino-http `customProps`). Public routes mount nothing → no session lookup on public reads.
- **CSRF (T9):** on state-changing methods `Origin` must be in `AUTH_ALLOWED_ORIGINS` (`src/config/auth.ts`, comma-separated, normalized like browsers serialize Origin; default host API :3000, Angular dev :4200, kind edge :8443). Protected routes: a missing Origin is rejected too (browsers always send it on non-GET; k6/curl must send it). Login/logout: `if-present` — foreign Origin rejected (login CSRF), none allowed (CLI). 403 `CSRF_REJECTED`. `Sec-Fetch-Site` / Referer fallback not used (`LAB:`).
- **Rate limit per user (P12.4):** the client bucket of a protected route is `user:<id>` (was the IP); login stays per IP. Env names `RATE_LIMIT_*_PER_IP_PER_MIN` unchanged (contract) but mean "per client".
- **Clients of protected routes (P12.5):** credentials only from the environment (`export AUTH_EMAIL=…`; `read -rs "AUTH_PASSWORD?Password: "; export AUTH_PASSWORD`), never arguments; Origin = the base URL's origin (override `AUTH_ORIGIN`). The user is created once with `npm run users:create` (admin for movie writes; the kind api pods use the host DB, so the same user works through Envoy).
  - k6 (`load/k6/lib/auth.ts`): `setup()` logs in once, VUs send `Cookie` + `Origin` explicitly (k6's per-VU jar is not shared with setup and would not send a Secure cookie over http), `teardown()` logs out; the cookie never reaches the summary file (`writeSummary` drops `setup_data`). Used by `version-bump.ts` (admin), `rate-limit.ts`, `rag-answer.ts` (viewer+). One run = one user = one client bucket.
  - Shell drills (`scripts/lib/auth-session.sh`): `auth_login BASE_URL [-k]` → `"${AUTH_HEADERS[@]}"` = `-H @<0600 temp file>` (token never in argv / `ps`), `auth_logout` at the end. Used by `p3-replica-lag`, `p3-lock`, `p4-redis-{pause,eviction,restart}`, `deploy/k8s/gateway/drills/p10-6-{b-timeouts,d-retry-patch,facts}.sh`. `LAB:` a crashed drill leaves its temp file until the next reboot / its session until idle expiry.
  - `npm run verify:trace`: creates an admin user + session directly in the `*_test` DB (`src/test/integration-auth.ts`), sets the API child's `AUTH_ALLOWED_ORIGINS` to its own URL.
  - Not affected: GET-only k6 scenarios (smoke, cached, cold, rollout, hpa), `search-contention.ts` (search is public), `probe-span-safety.ts` (malformed JSON is rejected by `express.json()` before any route), `agent-spike.ts` (talks to Ollama directly), MCP server / CLIs (in-process).
  - Drill caveat (P3.5 lock drill): every PATCH now first looks its session up on the write pool — under pool exhaustion the lookup queues too; compare with pre-P12.4 runs accordingly.
- **Metrics (P12.6, `src/infrastructure/metrics.ts`):** `auth_logins_total{outcome=success|failure}` — login attempts that reached the credential check (400 and 429 do not; 429 are in `rate_limit_decisions_total{route="auth_login"}`). **The failure reason is deliberately NOT a label:** `/v1/metrics` needs no auth — and through Envoy it is reachable from outside (HTTPRoute rule `default` has no match = every path; known since P10.2, `implementation-status.md` 4.2 — re-checked 2026-12-12) — so a counter split by `unknown_user`/`wrong_password` would let an attacker test whether an email exists by watching which series moves (T3). Reasons stay in the logs. Cleanup: `auth_sessions_cleanup_deleted_total`, `auth_sessions_cleanup_runs_total{outcome}` (same outcomes as outbox retention). All pre-created at 0.
- **Session cleanup (P12.6, `src/workers/session-cleanup.ts`):** run by the worker's retention loop (`outbox-retention-runner.ts`, every 10 min, after outbox retention): `DELETE … WHERE token_hash IN (SELECT … WHERE expires_at < now() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)` in batches, 30 s budget, 50 ms pause. Storage hygiene only — expiry is enforced in the lookup query, so a missed cleanup never extends a session. Idle-expired rows wait for their absolute expiry (no second index).
- **Reads of sessions:** primary only (read-after-write right after login; replica lag would yield a 401).
- **Cleanup:** worker deletes rows with `expires_at < now()` in batches (like outbox retention). Idle-expired rows are already rejected and linger until `expires_at` (bounded by the absolute TTL; no second index).

## Schema (P12.1, approved 2026-12-12)

Source of truth: `migrations/1797064918370_app_users_app_sessions.sql` — tables `app_users` (id uuid, normalized unique `email`, `password_hash` `$scrypt$…`, `role` admin|viewer, `created_at`, `disabled_at`) and `app_sessions` (PK `token_hash` = 32-byte sha256, FK `user_id` → `app_users` ON DELETE CASCADE, `created_at`, `last_seen_at`, `expires_at`; indexes on `user_id` and `expires_at`). New tables only: no lock on existing tables, deploy-compatible; rollback = Down (destroys users/sessions; revert the P12 code first).

**Naming (2026-12-12):** first attempt `users`/`sessions` failed on `migrate:up` (`relation "users" already exists`; rolled back, nothing applied): the local DB `nebula` holds an unrelated `users` table (integer id, `username`, 6 rows, FKs from `comments`/`photos` with ON DELETE CASCADE — not part of this project, left untouched). Owner deleted that migration file; tables prefixed `app_`. Below, "users"/"sessions" in prose mean `app_users`/`app_sessions`.

Open questions on the schema:
- No `updated_at` / `password_changed_at` / login audit table: login events go to logs + metric. Add only with a concrete need.
- `lower()` uses the DB collation; fine for ASCII emails. `LAB:` internationalized emails (IDN, Unicode local parts) are not normalized.
- Disabled users keep their row (no delete) so job/audit references stay meaningful later.

## Verification (P12 closure, 2026-12-12)

Commits: `748df64` P12.0–P12.2, `8a01ed2` P12.3, `4604d6b` P12.4, `b63a62f` P12.5, `883fe4c` P12.6, P12.7 drill + closure (this commit).

| Threat | Proof | Result |
|---|---|---|
| T1 online guessing | drill `MODE=limit` (default limits): 14 wrong logins | 401 × 10 (bucket capacity), 429 × 4, every 429 with `Retry-After`; `auth_logins_total{failure}` +10 (429s not counted) |
| T3 enumeration | unit (dummy hash verified for unknown emails, mutation-checked); route (identical 401 body for all 5 reasons); drill timing 30 × 2 interleaved | median 196.5 ms (known email, wrong password) vs 194.7 ms (unknown email), p90 199.4 / 201.4 ms — 0.9 % apart (≈ one scrypt each); no reason label in metrics (startup test) |
| T4 offline cracking | unit: scrypt N=2^15 r=8 p=3 (OWASP), params in the hash, bounded params from the DB, `maxmem` (mutation-checked); integration: `$scrypt$` CHECK | ≈ 195 ms/hash measured |
| T5 session theft from a DB dump | unit: DB key = sha256(token); integration: 32-byte CHECK | — |
| T6/T14 cookie | unit + route + drill on the real response | `__Host-sid=…; Max-Age=43200; Path=/; Secure; HttpOnly; SameSite=Strict`, no Domain |
| T8 fixation | unit (new token per login); drill: login presenting a planted cookie | new token issued, planted token → 401 |
| T9 CSRF | unit + route matrix (41 cases) + drill | foreign / missing Origin on admin PATCH → 403 `CSRF_REJECTED`; login with a foreign Origin → 403 |
| T10 escalation | unit (role rank) + route matrix + integration (role from the DB per request) + drill | anonymous 401, viewer 403 `FORBIDDEN`, admin 200 |
| T11 revocation | integration: set-password/disable delete sessions in one transaction; login-vs-disable race closed by `FOR SHARE` (+ counter-proof without it); idle/absolute expiry on the DB clock; drill | logout → 401; `users:disable` → the live session 401 at once; disabled user's login = the same 401 |
| T12 threadpool | measured: 8 concurrent hashes = 2 waves of 4 (≈ 405 ms); login global limit 300/min ≪ ≈ 20 hashes/s | **k6 login storm not run** (deferred) |
| T13 secrets in logs | `cookie`/`set-cookie` redacted (pre-existing); reason + `userId` only, never email/password/token (code review) | no automated log assertion |
| Clients (P12.5) | `npm run verify:trace` green; k6 `version-bump` 30 s with a session: 12005 iterations, PATCH 0 failed | drills P3/P4/P10.6 updated but not re-run (deferred) |

Tests: unit (sandbox, `npx vitest run`): 1029 passed; the 192 failures are all `listen EPERM` (route tests need local ports) — owner: full `npm test` and `npm run test:integration` green after every step. `npx tsc -p .` and `npm run k6:typecheck` 0.

**Not verified:** k6 login storm (T12); the P3/P4/P10.6 drills with sessions (only `bash -n` + the shared helper live via the k6/P12.7 path); behavior through Envoy (kind) — only on the host; per-IP login limit behind Envoy (no `trust proxy`); session cleanup on a real backlog (integration test only); no log assertion for T13.

## Open items (at closure 2026-12-12)

- ~~`/v1/metrics` of the API is reachable from outside through Envoy~~ — blocked at the edge 2026-12-13 (owner-approved option A over a separate metrics port): HTTPRoute `movies-api` rule `metrics-deny` (rule/5, `Exact /v1/metrics`, any method, beats `x-canary`) → Envoy Gateway `HTTPRouteFilter` `directResponse` 404 with the API's `ROUTE_NOT_FOUND` body. Scrapes unaffected (agent → pods, host Prometheus → :3000). Verified live 2026-12-13 (owner): `/v1/metrics` → 404 + `ROUTE_NOT_FOUND` body, also with `x-canary: always`; `/v1/movies` → 200. Not reported: agent targets still up. Still public on the API port (host mode, pod IP).
- Behind Envoy `req.ip` is Envoy's address (no `trust proxy`): the per-IP login bucket is shared by all clients in kind. **Not applicable in kind (decided 2026-12-13, owner):** the client IP is gone before Envoy — every client is a host process (Docker port mapping NATs it), and `externalTrafficPolicy: Cluster` SNATs control-plane → Envoy node (`envoy-proxy.yaml`), so with `trust proxy` the app would see a node IP instead of the Envoy pod IP: still one bucket, nothing testable. A wrong setting (`true` instead of a hop count) would let clients spoof `X-Forwarded-For` and get a fresh login bucket per request. Real fix needs a client IP that survives to Envoy (`externalTrafficPolicy: Local` with Envoy on the receiving node, or PROXY protocol from a load balancer), Envoy Gateway `ClientTrafficPolicy.clientIPDetection`, then Express `trust proxy` = exact hop count — with a real LB (P11 EKS mapping), not in kind.
- k6 login storm (T12: scrypt saturating the libuv threadpool, latency of other routes, RSS) not run — deferred to the end with the other long drills.
- No alert on login failures (credential stuffing): `auth_logins_total{outcome="failure"}` exists; threshold needs real traffic. `RateLimitGlobalExhausted` already fires for `route="auth_login"`.
- P3/P4/P10.6 drills updated for sessions but not re-run; with the other live drills at the very end (owner order 2026-12-12).
- No `users:list` / `users:set-role` / delete in the CLI (role changes via SQL); drill users `p12-drill-*@drill.local` stay disabled in the DB.
- `writeSummary` (k6) writes a summary file even when `setup()` fails (pre-existing; produced two empty run files on 2026-12-12).
- OIDC (A1) not started; MFA / password reset out of scope.
