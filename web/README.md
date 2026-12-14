# movies-web — Angular UI (P13)

Browser UI for the Movies API. Plan, decisions and steps: `docs/learning/current-phase.md` (P13).

Stack: Angular 22 (standalone, zoneless), Tailwind CSS 4, `@angular/cdk` (overlay/dialog/a11y primitives), Vitest.
No component library: PrimeNG became commercial (license key required), owner chose plain Tailwind (2026-12-12).

## Run

```bash
cd web
npm install --ignore-scripts   # own node_modules; the root project is not affected
npm start                      # ng serve on http://localhost:4200, /v1 proxied to http://localhost:3000
npm test                       # ng test (Vitest, jsdom)
npm run build                  # dist/movies-web/browser
npm run lint                   # ng lint (eslint.config.js)
npx playwright install chromium   # once: browser for e2e
npm run e2e                    # Playwright e2e against the real API (needs AUTH_EMAIL/AUTH_PASSWORD of an admin,
                               # API + worker running; side effects listed in e2e/ui.spec.ts)
```

The API must run on the host (`npm run dev` in the repo root). Log in with a user created by
`npm run users:create` (root). Use Chrome or Firefox: the session cookie is `__Host-sid; Secure`, which
browsers accept on `http://localhost` only through their localhost exception (Safari may refuse it).

## Security model (from P12 — do not change in the UI)

- Same origin, no BFF: the browser calls `/v1/*` on the page's origin (dev proxy on the host, Envoy in kind).
  The dev proxy (`proxy.conf.json`) forwards the browser's `Origin` unchanged — `changeOrigin` only rewrites
  `Host` — so the API's CSRF check sees `http://localhost:4200` (in the default `AUTH_ALLOWED_ORIGINS`).
  Proven by `scripts/p13-ui-drill.sh`.
- Video (phase V1): `/movies-media/*` is proxied to MinIO (`127.0.0.1:9000`) with `changeOrigin: false`.
  The API presigns URLs for `MEDIA_PUBLIC_ENDPOINT=http://localhost:4200`; SigV4 signs the `Host` header,
  so the proxy must keep `Host: localhost:4200` — rewriting it would make every video request 403.
  Video bytes go browser → proxy → MinIO, never through the API.
- The session cookie is `HttpOnly`: the UI never sees or stores a token (no `localStorage`/`sessionStorage`
  for auth). Who is logged in comes only from `GET /v1/auth/me`; a 401 means "go to login".
- Roles are enforced by the API; the UI hides what a role can't do, but never relies on that for security.

## Conventions

- **Components:** standalone, OnPush (the default since Angular 22 — don't set `changeDetection`; opting out to
  `Eager` is a lint error), `inject()`
  instead of constructor injection, `input()`/`output()`/`model()` functions, built-in control flow
  (`@if`/`@for`/`@switch`), no `NgModule`s.
- **State:** signals (`signal`/`computed`/`linkedSignal`); RxJS only at the HTTP boundary and for
  time-based streams (polling), converted with `toSignal` or subscribed with `takeUntilDestroyed`.
- **Layout:** `src/app/core/` (API client, auth, interceptors — app-wide singletons),
  `src/app/features/<feature>/` (routed pages, lazy via `loadComponent`), `src/app/shared/` (reusable UI).
- **HTTP:** only through typed services in `core/`; DTOs mirror the API contract (`{ error: { code, message } }`,
  RFC 3339 dates kept as strings, `ETag`/`If-Match`). No `any`; narrow `unknown` errors to a typed `ApiError`.
- **Forms:** typed reactive forms (`NonNullableFormBuilder`); server validation errors shown next to fields.
- **Styling:** Tailwind utilities only, using the semantic tokens from `@theme` in `src/styles.css`
  (`bg-surface`, `text-muted`, `bg-primary`, `border-border`, ...) instead of raw palette colors. No `!important`,
  no component CSS unless a utility can't express it. A pattern repeated 3+ times becomes a component in
  `shared/ui/`, not a CSS class.
- **Overlays:** `@angular/cdk` (`Dialog`, `Overlay`) — focus trapping, Escape and scroll handling come from there,
  not from hand-written code.
- **Lint:** `npm run lint` (angular-eslint + type-aware typescript-eslint + template accessibility rules,
  `eslint.config.js`). Formatting: Prettier (`.prettierrc`).
- **TypeScript:** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `strictTemplates`.
- **Tests:** Vitest via `ng test`; HTTP with `provideHttpClientTesting` + `HttpTestingController`; test behavior
  (what the user sees, what is requested), not private methods.
- **Accessibility** (no component library does it for us): native elements first (`<button>`, `<a>`, `<label>`,
  `<table>`), every input has a label, icon-only buttons have `aria-label`, visible focus (`focus-visible:` ring),
  async status/errors announced via `aria-live` or CDK `LiveAnnouncer`; template a11y lint rules are errors.
