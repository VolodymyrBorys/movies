# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-12 (session 34) · P12 Auth done and closed; P5 drills paused; P13 Angular UI next

Branch `p3-session-27-save` (in sync with origin at session start). Commits: `748df64` P12.0–P12.2, `8a01ed2` P12.3, `4604d6b` P12.4, `b63a62f` P12.5, `883fe4c` P12.6, `b98da42` P12.7 + closure. Uncommitted at save time: `CLAUDE.md` (P12 bullet, current phase, Redis limiter routes — owner-approved), this save, archive. Not pushed.

### Completed
- P5 live drills round paused before any drill ran (owner); plan kept in `phases.md` → Phase 5 → "Live drills round".
- P12 Auth (new phase, owner): threat model T1–T14, migration `app_users`/`app_sessions`, scrypt + users CLI, sessions + `login`/`logout`/`me`, `protect(role)` + CSRF Origin check + per-user rate limit, clients (k6, drills, `verify:trace`) on sessions, `auth_logins_total` + expired-session cleanup, live drill `scripts/p12-auth-drill.sh`. Details and verification table: `docs/progress/auth.md`.
- `CLAUDE.md` "Current state" updated (approved).

### Decisions
- Owner: A1 own sessions (OIDC later), A2 admin/viewer with public reads, A3 CLI-only users, A4 sessions in PG, A5 no BFF (UI on the same origin) — `auth.md` → Decisions.
- Owner: order after P12 = P13 Angular UI → P8 adversarial re-run, P9 HPA timeline, P10 write idempotency, P11 destroy runbook + trivy gate → all live drills at the very end.
- Tables prefixed `app_`: local DB `nebula` holds an unrelated `users` table (6 rows, FKs from `comments`/`photos`), left untouched.
- `auth_logins_total` without a reason label: `/v1/metrics` is public (also via Envoy) → per-reason series would allow email enumeration.

### Verification
- Assistant: `npx tsc -p .` 0 and `npm run k6:typecheck` 0 after every step; `npx vitest run` 1029 passed, 192 failed — all `listen EPERM` (route tests need ports); mutation checks on password (6), service (6), middleware (5) tests — all caught; `k6 inspect` on 3 scenarios; `bash -n` on all drills; scrypt measured ≈195 ms/hash, default `maxmem` fails (`ERR_CRYPTO_INVALID_SCRYPT_PARAMS`).
- Owner: `npm run migrate:up` (second attempt; first failed on the `users` clash, rolled back), full `npm test` + `npm run test:integration` green after P12.2–P12.6 (incl. the `FOR SHARE` race test), live login/me/logout via curl, `npm run verify:trace` green, k6 `version-bump` 30 s with a session (12005 iterations, PATCH 0 failed), `p12-auth-drill.sh` MODE=main + MODE=limit all checks passed (timing medians 196.5 vs 194.7 ms; 401 × 10 then 429 × 4).
- **Not verified:** k6 login storm (T12); P3/P4/P10.6 drills with sessions (not re-run); anything through Envoy/kind; session cleanup on a real backlog; no log assertion for T13.

### Known issues
- Pasting multi-line blocks into the terminal: hidden prompts (`read -rs`, `users:create`) swallow the next pasted line as the password — enter passwords by hand, one command at a time (cost 3 failed attempts this session).
- k6 `writeSummary` writes a summary file even when `setup()` fails (pre-existing).
- P12 open items: `auth.md` → "Open items" (`/v1/metrics` via Envoy, `trust proxy`, login-failure alert, no `users:list`/`set-role`, OIDC).
- Carried: pg's code-less `Connection terminated unexpectedly` → 500 (P1 open item 3); startup API log lines carry a `trace_id`; hypothesis: unidentified `movies-api:primary` sessions = kind api pods; P2–P11 open items (`phases.md`); `perf-window` edge under-counting; `max_slot_wal_keep_size = -1`; CI runs no migrations; `deploy.sh` P3.2 expand+contract back to back; `*.tfplan` to delete (owner). Sandbox: no docker/kube/local ports/GitHub credentials; `.env*` unreadable; temporary PostgreSQL cluster in the scratchpad was denied.

### Next steps
1. Owner: commit `CLAUDE.md` + this save (or ask the assistant), `git push`.
2. P13.0: plan the Angular UI with the owner — scope/screens, `web/` layout, Angular CLI as a dev dependency (approval), serving (dev-server proxy on :4200; static build behind Envoy in kind?), learning objective + verification. Facts from P12 in `current-phase.md`.
3. Later (owner order): P8/P9/P10/P11 open items, then all live drills (P5 D1–D5, P12 login storm, re-runs of P3/P4/P10.6 drills with sessions).
