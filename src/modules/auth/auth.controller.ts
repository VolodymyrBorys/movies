import type { Request, Response } from "express";
import { authLoginsTotal } from "../../infrastructure/metrics.ts";
import { AppError } from "../../utils/errors.ts";
import { unauthenticated } from "./auth.middleware.ts";
import { authService } from "./auth.service.ts";
import { clearSessionCookieHeader, readSessionCookie, sessionCookieHeader } from "./session-token.ts";
import type { SessionUser } from "./sessions.repository.ts";
import type { LoginBody } from "./validation/login.ts";

// HTTP side of /v1/auth/* (P12.3). Responses carry `Cache-Control: no-store`: they are
// per-user and must not be kept by a browser or proxy cache.

export interface AuthUserResponse {
  data: { user: SessionUser };
}

/** POST /v1/auth/login → 200 + Set-Cookie, or 401 INVALID_CREDENTIALS (same for every failure). */
export const login = async (req: Request, res: Response) => {
  const { email, password } = res.locals.validatedBody as LoginBody;
  res.setHeader("Cache-Control", "no-store");

  const result = await authService.login(email, password);

  authLoginsTotal.inc({ outcome: result.kind === "ok" ? "success" : "failure" });
  if (result.kind === "invalid") {
    // Reason for operators only; no email (PII) and never the password.
    req.log.warn({ reason: result.reason }, "Login failed");
    throw new AppError("Invalid email or password", { code: "INVALID_CREDENTIALS", statusCode: 401 });
  }

  req.log.info({ userId: result.user.id }, "Login succeeded");
  res.setHeader("Set-Cookie", sessionCookieHeader(result.token, result.maxAgeSeconds));
  const body: AuthUserResponse = { data: { user: result.user } };
  res.status(200).json(body);
};

/** POST /v1/auth/logout → 204 always (idempotent); deletes the session row, clears the cookie. */
export const logout = async (req: Request, res: Response) => {
  const token = readSessionCookie(req.headers.cookie);
  if (token !== null) await authService.logout(token);

  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Set-Cookie", clearSessionCookieHeader());
  res.status(204).end();
};

/** GET /v1/auth/me → the session's user, or 401 (stale cookie cleared). */
export const me = async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const token = readSessionCookie(req.headers.cookie);
  const user = token === null ? null : await authService.authenticate(token);

  if (user === null) {
    if (req.headers.cookie !== undefined) res.setHeader("Set-Cookie", clearSessionCookieHeader());
    throw unauthenticated();
  }

  const body: AuthUserResponse = { data: { user } };
  res.status(200).json(body);
};
