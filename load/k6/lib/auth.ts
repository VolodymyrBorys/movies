// Session for k6 scenarios that call protected routes (P12.5): movie writes need an admin,
// review / RAG answer / agent a viewer+ session, plus an allowed Origin (CSRF check, P12.4).
//
// setup() logs in ONCE and returns the cookie; every VU sends it explicitly (k6's per-VU
// cookie jar is not shared with setup(), and it would not send a Secure cookie over http).
// One session = one user = one client bucket of the app's rate limiter (per user since P12.4).
//
// Credentials from the ENVIRONMENT, not `-e` (command lines end up in shell history):
//   export AUTH_EMAIL=you@example.io
//   read -rs "AUTH_PASSWORD?Password: "; export AUTH_PASSWORD; echo      # zsh
// `k6 run` copies the process environment into __ENV.
// The cookie never reaches the summary file: writeSummary() drops setup_data.

import http from "k6/http";
import { BASE_URL } from "./common.ts";

/** Origin of BASE_URL unless AUTH_ORIGIN is set; must be in the API's AUTH_ALLOWED_ORIGINS. */
export const ORIGIN = __ENV.AUTH_ORIGIN || BASE_URL.replace(/^(https?:\/\/[^/]+).*$/, "$1");

const COOKIE_NAME = "__Host-sid";

export interface AuthSetupData {
  /** `__Host-sid=<token>` — a secret: never log it. */
  authCookie: string;
}

export function login(): AuthSetupData {
  const email = __ENV.AUTH_EMAIL;
  const password = __ENV.AUTH_PASSWORD;
  if (!email || !password) {
    throw new Error("export AUTH_EMAIL and AUTH_PASSWORD (a user with the role this scenario needs)");
  }

  const res = http.post(`${BASE_URL}/v1/auth/login`, JSON.stringify({ email, password }), {
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    tags: { name: "setup: login" },
    timeout: "10s",
  });
  if (res.status !== 200) {
    throw new Error(`POST /v1/auth/login answered ${res.status} (credentials, login rate limit, or Origin ${ORIGIN})`);
  }

  const token =
    res.cookies[COOKIE_NAME]?.[0]?.value ??
    /__Host-sid=([A-Za-z0-9_-]{43});/.exec(String(res.headers["Set-Cookie"] ?? ""))?.[1];
  if (!token) throw new Error(`login: no ${COOKIE_NAME} cookie in the response`);
  return { authCookie: `${COOKIE_NAME}=${token}` };
}

/** Headers for a protected request. */
export function authHeaders(data: AuthSetupData): Record<string, string> {
  return { Cookie: data.authCookie, Origin: ORIGIN };
}

/** teardown(): delete the session (otherwise it lives until its idle timeout). */
export function logout(data: AuthSetupData): void {
  http.post(`${BASE_URL}/v1/auth/logout`, null, {
    headers: authHeaders(data),
    tags: { name: "teardown: logout" },
    timeout: "10s",
  });
}
