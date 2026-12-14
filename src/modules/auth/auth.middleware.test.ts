import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";

// Middleware decisions without HTTP (no port needed): Origin check per method/mode, 401/403,
// role ranking, stale-cookie clearing, locals. Wiring per route: route-protection.test.ts.

vi.mock("../../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});
vi.mock("../../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));

const { requireRole, requireSameOrigin } = await import("./auth.middleware.ts");
const { AppError } = await import("../../utils/errors.ts");
const { SESSION_COOKIE, newSessionToken } = await import("./session-token.ts");

const ORIGINS = new Set(["http://localhost:4200"]);
const TOKEN = newSessionToken().token;
const ADMIN = { id: "a", email: "a@test.io", role: "admin" } as const;
const VIEWER = { id: "v", email: "v@test.io", role: "viewer" } as const;

function call(handler: (req: Request, res: Response, next: NextFunction) => unknown, req: Partial<Request>) {
  const headers = new Map<string, string>();
  const res = { locals: {} as Record<string, unknown>, setHeader: (k: string, v: string) => headers.set(k, v) };
  const next = vi.fn<(error?: unknown) => void>();
  const result = handler({ headers: {}, method: "POST", ...req } as Request, res as unknown as Response, next as NextFunction);
  return { result, res, headers, next };
}

function errorCode(next: ReturnType<typeof vi.fn>): string | undefined {
  const error: unknown = next.mock.calls[0]?.[0];
  return error instanceof AppError ? `${error.statusCode} ${error.code}` : undefined;
}

describe("requireSameOrigin", () => {
  it.each(["GET", "HEAD", "OPTIONS"])("lets safe method %s through without an Origin", (method) => {
    const { next } = call(requireSameOrigin("required", ORIGINS), { method });
    expect(next).toHaveBeenCalledWith();
  });

  it.each(["POST", "PATCH", "DELETE", "PUT"])("required: %s with an allowed Origin passes", (method) => {
    const { next } = call(requireSameOrigin("required", ORIGINS), { method, headers: { origin: "http://localhost:4200" } });
    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    ["missing", undefined],
    ["foreign", "https://evil.example"],
    ["same host, other port", "http://localhost:3001"],
    ["other scheme", "https://localhost:4200"],
    ["opaque (sandboxed iframe)", "null"],
    ["trailing slash", "http://localhost:4200/"],
  ])("required: rejects a %s Origin with 403 CSRF_REJECTED", (_name, origin) => {
    const { next } = call(requireSameOrigin("required", ORIGINS), { headers: origin === undefined ? {} : { origin } });
    expect(errorCode(next)).toBe("403 CSRF_REJECTED");
  });

  it("if-present: allows a missing Origin (CLI), rejects a foreign one (login CSRF)", () => {
    expect(call(requireSameOrigin("if-present", ORIGINS), {}).next).toHaveBeenCalledWith();
    const foreign = call(requireSameOrigin("if-present", ORIGINS), { headers: { origin: "https://evil.example" } });
    expect(errorCode(foreign.next)).toBe("403 CSRF_REJECTED");
  });
});

describe("requireRole", () => {
  const cookie = `${SESSION_COOKIE}=${TOKEN}`;

  it("no cookie → 401, no lookup, nothing cleared", async () => {
    const authenticate = vi.fn(async () => ADMIN);
    const { result, next, headers } = call(requireRole("viewer", { authenticate }), {});
    await result;

    expect(errorCode(next)).toBe("401 UNAUTHENTICATED");
    expect(authenticate).not.toHaveBeenCalled();
    expect(headers.has("Set-Cookie")).toBe(false);
  });

  it("invalid/expired session → 401 and the stale cookie is cleared", async () => {
    const authenticate = vi.fn(async () => null);
    const { result, next, headers } = call(requireRole("viewer", { authenticate }), { headers: { cookie } });
    await result;

    expect(authenticate).toHaveBeenCalledWith(TOKEN);
    expect(errorCode(next)).toBe("401 UNAUTHENTICATED");
    expect(headers.get("Set-Cookie")).toMatch(/Max-Age=0/);
  });

  it.each([
    ["viewer", "viewer", true],
    ["admin", "viewer", true],
    ["admin", "admin", true],
    ["viewer", "admin", false],
  ] as const)("%s on a %s route → allowed=%s; user stored in locals either way", async (has, needs, allowed) => {
    const user = has === "admin" ? ADMIN : VIEWER;
    const { result, next, res } = call(requireRole(needs, { authenticate: async () => user }), { headers: { cookie } });
    await result;

    expect(res.locals.authUser).toEqual(user);
    if (allowed) expect(next).toHaveBeenCalledWith();
    else expect(errorCode(next)).toBe("403 FORBIDDEN");
  });
});
