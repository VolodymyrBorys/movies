# Current phase: P13 Angular UI — not planned yet

_Read at session start. Chosen by the owner 2026-12-12 (order: P12 Auth → P13 Angular UI → selected open items → all live drills at the very end). Previous: P12 Auth closed 2026-12-12 (`phases.md` → Phase 12, `docs/progress/auth.md`)._

**Next task (2026-12-12):** plan P13 with the owner before any code: scope (which screens: movie list/details, login, admin edit, review request/poll, RAG answer?), where the app lives (`web/` in this repo), Angular CLI as a new dev dependency (approval), how it is served (dev-server proxy on the host; static build behind Envoy in kind?), tests, what it proves (learning objective + verification).

**Facts from P12 the UI must respect:**
- No BFF (A5): the browser calls `/v1/*` on the SAME origin — host: Angular dev server proxy (`http://localhost:4200` is already in the default `AUTH_ALLOWED_ORIGINS`); kind: one Envoy origin (`https://127.0.0.1:8443`).
- Session = cookie `__Host-sid` (`HttpOnly; Secure; SameSite=Strict`): the UI never reads the token; `GET /v1/auth/me` tells who is logged in; 401 → login screen.
- State-changing requests need an allowed `Origin` (browsers send it) — no CSRF token to manage.
- Roles: movie writes admin; review/RAG answer/agent viewer+; reads public. Users only via `npm run users:create`.
- Error shape `{ error: { code, message } }`; 429 with `Retry-After`; dates RFC 3339 with microseconds; `ETag`/`If-Match` on movie PATCH (412 on conflict).

## Steps

- [ ] **P13.0** plan + approvals (scope, dependency, serving, verification)
