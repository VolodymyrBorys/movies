import type { NextFunction, Request, RequestHandler, Response } from "express";
import { allowedOrigins as defaultAllowedOrigins } from "../../config/auth.ts";
import { AppError, asyncHandler } from "../../utils/errors.ts";
import { authService } from "./auth.service.ts";
import { clearSessionCookieHeader, readSessionCookie } from "./session-token.ts";
import type { SessionUser } from "./sessions.repository.ts";
import type { UserRole } from "./user-input.ts";

// Route protection (P12.4): CSRF Origin check + session + role, per the access matrix in
// docs/progress/auth.md. Public routes mount none of this, so a public read costs no session
// lookup.

declare global {
  namespace Express {
    interface Locals {
      /** Set by requireRole: the authenticated user of this request. */
      authUser?: SessionUser;
    }
  }
}

/** admin can do everything a viewer can. */
const ROLE_RANK: Readonly<Record<UserRole, number>> = { viewer: 1, admin: 2 };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function unauthenticated(): AppError {
  return new AppError("Authentication required", { code: "UNAUTHENTICATED", statusCode: 401 });
}

function forbidden(): AppError {
  return new AppError("Insufficient permissions", { code: "FORBIDDEN", statusCode: 403 });
}

function csrfRejected(): AppError {
  return new AppError("Cross-origin request rejected", { code: "CSRF_REJECTED", statusCode: 403 });
}

/**
 * CSRF (T9), defense in depth next to SameSite=Strict. State-changing methods only.
 * - "required": the request carries the session cookie as its authority, so a browser
 *   request must prove where it comes from — `Origin` must be in the allow-list; a missing
 *   Origin is rejected too (modern browsers send it on every non-GET fetch/form request;
 *   non-browser clients such as k6/curl must send it explicitly).
 * - "if-present": login/logout carry no authority from a cookie (login CSRF: a foreign page
 *   logging the victim into the attacker's account) — reject a foreign Origin, allow none
 *   (CLI/scripts).
 */
export function requireSameOrigin(
  mode: "required" | "if-present",
  origins: ReadonlySet<string> = defaultAllowedOrigins,
): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (SAFE_METHODS.has(req.method)) return next();

    const origin = req.headers.origin;
    if (origin === undefined) {
      if (mode === "required") next(csrfRejected());
      else next();
      return;
    }
    if (!origins.has(origin)) {
      next(csrfRejected());
      return;
    }
    next();
  };
}

/**
 * Session + minimum role. 401 when there is no valid session (a stale cookie is cleared),
 * 403 when the role is too low. The user goes to `res.locals.authUser` (rate limiting keys on
 * it, access logs carry its id). The role is read from the DB on every request (T10).
 */
export function requireRole(
  role: UserRole,
  service: Pick<typeof authService, "authenticate"> = authService,
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = readSessionCookie(req.headers.cookie);
    const user = token === null ? null : await service.authenticate(token);

    if (user === null) {
      if (req.headers.cookie !== undefined && token !== null) res.setHeader("Set-Cookie", clearSessionCookieHeader());
      next(unauthenticated());
      return;
    }

    res.locals.authUser = user;
    if (ROLE_RANK[user.role] < ROLE_RANK[role]) {
      next(forbidden());
      return;
    }
    next();
  };
}

/** Both checks in the order that matters: a cross-origin request never reaches the DB. */
export function protect(role: UserRole): RequestHandler[] {
  return [requireSameOrigin("required"), asyncHandler(requireRole(role))];
}
