import type { Express } from "express";
import request from "supertest";
import { SESSION_COOKIE } from "../modules/auth/session-token.ts";

// HTTP tests of protected routes (P12.4): a supertest agent that sends a session cookie and
// an allowed Origin on every request. Route tests (with a mocked AuthService) only need the
// cookie to be well-formed; integration tests pass a real token from createTestSession().

/** In the default AUTH_ALLOWED_ORIGINS (src/config/auth.ts). */
export const TEST_ORIGIN = "http://localhost:3000";

/** Well-formed (43 base64url chars); route tests map it to a user via a mocked AuthService. */
export const TEST_SESSION_TOKEN = "T".repeat(43);

export function signedIn(app: Express, token: string = TEST_SESSION_TOKEN) {
  return request.agent(app).set("Cookie", `${SESSION_COOKIE}=${token}`).set("Origin", TEST_ORIGIN);
}

export const TEST_ADMIN = { id: "00000000-0000-4000-8000-00000000000a", email: "admin@test.io", role: "admin" } as const;
export const TEST_VIEWER = { id: "00000000-0000-4000-8000-00000000000b", email: "viewer@test.io", role: "viewer" } as const;
