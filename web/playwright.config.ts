import { defineConfig, devices } from '@playwright/test';

const UI_URL = process.env['UI_URL'] ?? 'http://localhost:4200';
/** P13.8: against the kind edge (Envoy + nginx), e.g. UI_URL=https://127.0.0.1:8443 — no dev server. */
const EDGE = process.env['UI_URL'] !== undefined;

/**
 * P13.7 e2e against the REAL API (host `npm run dev` + `npm run worker`) through the Angular dev
 * server — the same origin and proxy the browser uses. Run by the owner (see e2e/ui.spec.ts).
 */
export default defineConfig({
  testDir: './e2e',
  // One real database, one session, login rate limit (10/min per IP): run serially.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: UI_URL,
    // No traces: a trace records request bodies and cookies (the login password, the session token).
    trace: 'off',
    screenshot: 'only-on-failure',
    // The kind edge uses a local CA (cert-manager, P10.3) that the browser does not trust.
    ignoreHTTPSErrors: EDGE,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  ...(EDGE
    ? {}
    : {
        webServer: {
          command: 'npm start',
          url: UI_URL,
          reuseExistingServer: true,
          timeout: 120_000,
        },
      }),
});
