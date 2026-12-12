# Current phase: P12 Auth — own sessions, roles (admin/viewer)

_Read at session start. Chosen by the owner 2026-12-12. Decisions, threat model, mechanism and schema: `docs/progress/auth.md`. Previous: P5 live drills round paused before any drill ran (plan kept in `phases.md` → Phase 5 → "Live drills round"). Next after P12: P13 Angular UI (not planned yet)._

**Goal:** protect movie writes (admin) and billable endpoints (viewer+) with server-side sessions in PostgreSQL, without new dependencies, and prove each threat-model mitigation (T1–T14) with a test or a drill.

**Owner decisions (2026-12-12):** A1 own sessions (OIDC possible later, replaces only the credential check); A2 roles admin/viewer, reads public; A3 users via CLI only; A4 sessions in PostgreSQL (primary).

**Approvals needed (asked 2026-12-12):** API contract change (writes/billable → 401/403), schema (2 new tables), new env (`SESSION_IDLE_TTL`, `SESSION_ABSOLUTE_TTL`, `SESSION_TOUCH_INTERVAL`, `AUTH_ALLOWED_ORIGINS`, `RATE_LIMIT_LOGIN_*`; owner adds names to `.env.example`), new npm scripts `users:*`. No new dependencies.

**Next task (2026-12-12):** owner: `npm test` + `npm run test:integration` (P12.6), retry the k6 `version-bump` proof (P12.5); then P12.7 drills/proofs (fixation, CSRF, timing, login 429, disable → 401, login storm).

**Order after P12 (owner, 2026-12-12):** P13 Angular UI; open items to revisit: P8 live re-run of the adversarial set, P9 HPA timeline, P10 app-level write idempotency, P11 destroy runbook + trivy gate; **all live drills (P5 D1–D5 and other phases') at the very end.**

## Steps

- [x] **P12.0** threat model + access matrix + schema proposal — `docs/progress/auth.md` (approved by the owner 2026-12-12)
- [x] **P12.1** migration `migrations/1797064918370_app_users_app_sessions.sql` (tables prefixed `app_` after a clash with an unrelated local `users` table — `auth.md` → Schema; applied by the owner 2026-12-12)
- [x] **P12.2** password module (`crypto.scrypt` N=2^15 r=8 p=3, OWASP-checked, ≈195 ms/hash measured) + CLI `users:create` / `users:set-password` / `users:disable` — committed `748df64`; integration tests green (owner, 2026-12-12)
- [x] **P12.3** sessions + `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/me`; login limiter `auth_login`; dummy hash; `FOR SHARE` against the disable race — code + unit tests (mutation-checked); route + integration tests green incl. the FOR SHARE race test (owner, 2026-12-12); live check done (owner, 2026-12-12); committed `8a01ed2`
- [x] **P12.4** `protect(role)` = CSRF `Origin` check + session + role, wired per the access matrix (movie writes admin; review/rag answer/agent viewer+; login/logout Origin if-present); rate-limit client bucket by `userId`; `userId` in access logs — code + unit tests done 2026-12-12 (assistant, mutation-checked); route tests (`route-protection.test.ts` + updated movies/movie-review/rag/agent tests) and integration tests (real admin session) written; route + integration tests green, `.env.example` names added (owner, 2026-12-12)
- [ ] **P12.5** HTTP clients of protected routes get a session: `load/k6/lib/auth.ts` (k6 `version-bump`, `rate-limit`, `rag-answer`), `scripts/lib/auth-session.sh` (drills P3/P4 + kind P10.6), `verify-trace-e2e.ts` (session created in the test DB) — code done 2026-12-12 (assistant: `tsc`, `k6:typecheck`, `k6 inspect`, `bash -n`, helper failure paths offline); `npm run verify:trace` green (owner, 2026-12-12); open: k6 live proof — first `version-bump` run failed in setup with login 401 (password in env most likely not the real one: pasted block), retry; drills stay deferred to the end
- [x] **P12.6** `auth_logins_total{outcome=success|failure}` (no reason label: `/v1/metrics` is public, enumeration), `auth_sessions_cleanup_*`; worker deletes absolutely expired sessions in the retention loop (`src/workers/session-cleanup.ts`) — code + unit tests done 2026-12-12 (assistant); integration test `session-cleanup.int.test.ts` + route test assertions written; unit + route + integration tests green (owner, 2026-12-12)
- [ ] **P12.7** proof (owner drills): fixation, CSRF 403, timing known vs unknown email, login 429, disable → 401, k6 login storm (threadpool/RSS)
- [ ] **Closure** — `auth.md` (verified vs not, open items), `phases.md`, roadmap, `implementation-status.md`, `CLAUDE.md` "Current state"
