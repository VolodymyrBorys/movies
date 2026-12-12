import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// HTTP-level test of /v1/auth/* (P12.3): real app, router, validation, rate-limit middleware
// and controller; AuthService replaced (its decisions: auth.service.test.ts; its SQL:
// sessions.repository.int.test.ts). Rate limiter: fake Redis reply of the Lua script
// ({allowed, retryAfterMs, client tokens, global tokens}), as in movie-review.test.ts.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});
vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));

const { sendCommand } = vi.hoisted(() => ({ sendCommand: vi.fn() }));
vi.mock("../infrastructure/redis.ts", () => ({
  REDIS: { client: { sendCommand }, getMoviesListVersion: vi.fn(), get: vi.fn(), set: vi.fn(), invalidateMoviesList: vi.fn() },
}));

const { login, authenticate, logout } = vi.hoisted(() => ({
  login: vi.fn(),
  authenticate: vi.fn(),
  logout: vi.fn(),
}));
vi.mock("../modules/auth/auth.service.ts", () => ({ authService: { login, authenticate, logout } }));

const { app } = await import("../app.ts");
const { SESSION_COOKIE, newSessionToken } = await import("../modules/auth/session-token.ts");
const { authLoginsTotal } = await import("../infrastructure/metrics.ts");
const { metricValue } = await import("../test/metric-value.ts");
const logins = (outcome: string) => metricValue(authLoginsTotal, { outcome });

const USER = { id: "u-1", email: "bob@example.io", role: "admin" };
const TOKEN = newSessionToken().token;

beforeEach(() => {
  vi.clearAllMocks();
  sendCommand.mockResolvedValue([1, 0, 9, 299]);
});

describe("POST /v1/auth/login", () => {
  it("200: user in the body, session in a __Host- cookie, no-store", async () => {
    login.mockResolvedValue({ kind: "ok", token: TOKEN, user: USER, maxAgeSeconds: 43200 });

    const res = await request(app).post("/v1/auth/login").send({ email: "Bob@Example.io", password: "pw" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { user: USER } });
    expect(login).toHaveBeenCalledWith("Bob@Example.io", "pw");
    expect(res.headers["cache-control"]).toBe("no-store");
    const cookie = res.headers["set-cookie"]?.[0] ?? "";
    expect(cookie).toBe(`${SESSION_COOKIE}=${TOKEN}; Max-Age=43200; Path=/; Secure; HttpOnly; SameSite=Strict`);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });

  it.each(["unknown_user", "wrong_password", "disabled", "changed_during_login", "broken_hash"])(
    "401 INVALID_CREDENTIALS for %s — identical response, no cookie",
    async (reason) => {
      login.mockResolvedValue({ kind: "invalid", reason });

      const res = await request(app).post("/v1/auth/login").send({ email: "bob@example.io", password: "pw" });

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: { code: "INVALID_CREDENTIALS", message: "Invalid email or password" } });
      expect(res.headers["set-cookie"]).toBeUndefined();
    },
  );

  it.each([
    ["missing password", { email: "bob@example.io" }],
    ["extra field", { email: "bob@example.io", password: "pw", role: "admin" }],
    ["password not a string", { email: "bob@example.io", password: 123 }],
  ])("400 for %s, before the limiter and the service", async (_name, body) => {
    const res = await request(app).post("/v1/auth/login").send(body);

    expect(res.status).toBe(400);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
  });

  it("429 + Retry-After when the login bucket is empty; the service is not called", async () => {
    sendCommand.mockResolvedValue([0, 6_000, 0, 250]);

    const res = await request(app).post("/v1/auth/login").send({ email: "bob@example.io", password: "pw" });

    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("6");
    expect(login).not.toHaveBeenCalled();
    const args = sendCommand.mock.calls[0]?.[0] as string[] | undefined;
    expect(args?.join(" ")).toContain("rl:{auth_login}");
  });

  it("503 RATE_LIMIT_UNAVAILABLE when Redis fails (fail-closed)", async () => {
    sendCommand.mockRejectedValue(new Error("redis down"));

    const res = await request(app).post("/v1/auth/login").send({ email: "bob@example.io", password: "pw" });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("RATE_LIMIT_UNAVAILABLE");
    expect(login).not.toHaveBeenCalled();
  });
});

describe("auth_logins_total (P12.6)", () => {
  it("counts success and failure; 400 and 429 never reach the credential check", async () => {
    const [ok0, fail0] = [await logins("success"), await logins("failure")];

    login.mockResolvedValueOnce({ kind: "ok", token: TOKEN, user: USER, maxAgeSeconds: 43200 });
    await request(app).post("/v1/auth/login").send({ email: "bob@example.io", password: "pw" });
    login.mockResolvedValueOnce({ kind: "invalid", reason: "unknown_user" });
    await request(app).post("/v1/auth/login").send({ email: "nobody@example.io", password: "pw" });
    await request(app).post("/v1/auth/login").send({ email: "bob@example.io" }); // 400
    sendCommand.mockResolvedValueOnce([0, 6_000, 0, 250]);
    await request(app).post("/v1/auth/login").send({ email: "bob@example.io", password: "pw" }); // 429

    expect((await logins("success")) - ok0).toBe(1);
    expect((await logins("failure")) - fail0).toBe(1);
  });
});

describe("GET /v1/auth/me", () => {
  it("200 with the session's user", async () => {
    authenticate.mockResolvedValue(USER);

    const res = await request(app).get("/v1/auth/me").set("Cookie", `${SESSION_COOKIE}=${TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { user: USER } });
    expect(authenticate).toHaveBeenCalledWith(TOKEN);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  // P13 Q4: anonymous = 200 { user: null }, not 401.
  it("200 { user: null } without a cookie; the DB is not asked", async () => {
    const res = await request(app).get("/v1/auth/me");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { user: null } });
    expect(authenticate).not.toHaveBeenCalled();
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("200 { user: null } and the stale cookie cleared for an expired/revoked session", async () => {
    authenticate.mockResolvedValue(null);

    const res = await request(app).get("/v1/auth/me").set("Cookie", `${SESSION_COOKIE}=${TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { user: null } });
    expect(res.headers["set-cookie"]?.[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=; Max-Age=0`));
  });

  it("200 { user: null } for a malformed cookie value without a DB lookup", async () => {
    const res = await request(app).get("/v1/auth/me").set("Cookie", `${SESSION_COOKIE}=garbage`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { user: null } });
    expect(authenticate).not.toHaveBeenCalled();
  });
});

describe("POST /v1/auth/logout", () => {
  it("204: deletes the session and clears the cookie", async () => {
    logout.mockResolvedValue(undefined);

    const res = await request(app).post("/v1/auth/logout").set("Cookie", `${SESSION_COOKIE}=${TOKEN}`);

    expect(res.status).toBe(204);
    expect(logout).toHaveBeenCalledWith(TOKEN);
    expect(res.headers["set-cookie"]?.[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=; Max-Age=0`));
  });

  it("204 without a session too (idempotent)", async () => {
    const res = await request(app).post("/v1/auth/logout");

    expect(res.status).toBe(204);
    expect(logout).not.toHaveBeenCalled();
  });
});
