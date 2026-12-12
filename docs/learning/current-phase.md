# Current phase: P12 Auth — own sessions, roles (admin/viewer)

_Read at session start. Chosen by the owner 2026-12-12. Decisions, threat model, mechanism and schema: `docs/progress/auth.md`. Previous: P5 live drills round paused before any drill ran (plan kept in `phases.md` → Phase 5 → "Live drills round"). Next after P12: P13 Angular UI (not planned yet)._

**Goal:** protect movie writes (admin) and billable endpoints (viewer+) with server-side sessions in PostgreSQL, without new dependencies, and prove each threat-model mitigation (T1–T14) with a test or a drill.

**Owner decisions (2026-12-12):** A1 own sessions (OIDC possible later, replaces only the credential check); A2 roles admin/viewer, reads public; A3 users via CLI only; A4 sessions in PostgreSQL (primary).

**Approvals needed (asked 2026-12-12):** API contract change (writes/billable → 401/403), schema (2 new tables), new env (`SESSION_IDLE_TTL`, `SESSION_ABSOLUTE_TTL`, `SESSION_TOUCH_INTERVAL`, `AUTH_ALLOWED_ORIGINS`, `RATE_LIMIT_LOGIN_*`; owner adds names to `.env.example`), new npm scripts `users:*`. No new dependencies.

**Next task (2026-12-12):** owner: `npm test` (new `src/routes/auth.test.ts`) + `npm run test:integration` (new `users.repository.int.test.ts`, `sessions.repository.int.test.ts`), add the 5 new env names to `.env.example`, create a first admin, live check of login/me/logout (commands in the session reply); then P12.4.

**Order after P12 (owner, 2026-12-12):** P13 Angular UI; open items to revisit: P8 live re-run of the adversarial set, P9 HPA timeline, P10 app-level write idempotency, P11 destroy runbook + trivy gate; **all live drills (P5 D1–D5 and other phases') at the very end.**

## Steps

- [x] **P12.0** threat model + access matrix + schema proposal — `docs/progress/auth.md` (approved by the owner 2026-12-12)
- [x] **P12.1** migration `migrations/1797064918370_app_users_app_sessions.sql` (tables prefixed `app_` after a clash with an unrelated local `users` table — `auth.md` → Schema; applied by the owner 2026-12-12)
- [x] **P12.2** password module (`crypto.scrypt` N=2^15 r=8 p=3, OWASP-checked, ≈195 ms/hash measured) + CLI `users:create` / `users:set-password` / `users:disable` — committed `748df64`; integration tests green (owner, 2026-12-12)
- [ ] **P12.3** sessions + `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/me`; login limiter `auth_login`; dummy hash; `FOR SHARE` against the disable race — code + unit tests (mutation-checked); route + integration tests green incl. the FOR SHARE race test (owner, 2026-12-12); open: live check
- [ ] **P12.4** middleware `authenticate` / `requireRole` / CSRF `Origin` check, wired per the access matrix; rate-limit client bucket by `userId`; route tests (owner)
- [ ] **P12.5** update HTTP clients broken by 401: k6 scenarios with writes/billable calls, `verify:trace`, drill scripts, integration/route tests (list by grep at this step)
- [ ] **P12.6** metric `auth_logins_total{outcome}` (pre-created at 0), worker cleanup of expired sessions
- [ ] **P12.7** proof (owner drills): fixation, CSRF 403, timing known vs unknown email, login 429, disable → 401, k6 login storm (threadpool/RSS)
- [ ] **Closure** — `auth.md` (verified vs not, open items), `phases.md`, roadmap, `implementation-status.md`, `CLAUDE.md` "Current state"
