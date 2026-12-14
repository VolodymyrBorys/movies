import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// P12.4 access matrix (docs/progress/auth.md) over real routing: which routes need which role,
// that CSRF is checked before the session lookup, and that the checks run before validation,
// the rate limiter and any storage. AuthService replaced: token → user. Handlers are never
// reached in the rejecting cases, so PG/Redis mocks only need to exist.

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

const ADMIN_TOKEN = "A".repeat(43);
const VIEWER_TOKEN = "V".repeat(43);
const { authenticate } = vi.hoisted(() => ({ authenticate: vi.fn() }));
vi.mock("../modules/auth/auth.service.ts", () => ({ authService: { authenticate } }));

const { app } = await import("../app.ts");
const { PG } = await import("../infrastructure/postgres.ts");
const { TEST_ADMIN, TEST_ORIGIN, TEST_VIEWER } = await import("../test/http-auth.ts");
const { SESSION_COOKIE } = await import("../modules/auth/session-token.ts");

const MOVIE = "11111111-1111-4111-8111-111111111111";

type Method = "post" | "put" | "patch" | "delete";
const ADMIN_ROUTES: ReadonlyArray<[Method, string]> = [
  ["post", "/v1/movies"],
  ["patch", `/v1/movies/${MOVIE}`],
  ["delete", `/v1/movies/${MOVIE}`],
  // V2 uploads (V2-a: admin only).
  ["post", `/v1/movies/${MOVIE}/uploads`],
  ["post", `/v1/media-uploads/${MOVIE}/part-urls`],
  ["post", `/v1/media-uploads/${MOVIE}/complete`],
  ["delete", `/v1/media-uploads/${MOVIE}`],
];
const VIEWER_ROUTES: ReadonlyArray<[Method, string]> = [
  ["post", `/v1/movies/${MOVIE}/review`],
  ["post", "/v1/rag/answer"],
  ["post", "/v1/agent/ask"],
  ["post", "/v1/agent/ask/stream"],
  // V1.6 watch progress: state-changing, so the Origin check applies like on any write.
  ["put", `/v1/movies/${MOVIE}/progress`],
  ["delete", `/v1/movies/${MOVIE}/progress`],
];
const PROTECTED = [...ADMIN_ROUTES, ...VIEWER_ROUTES];

function send(method: Method, path: string, headers: Record<string, string>) {
  let req = request(app)[method](path);
  for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
  // Invalid body on purpose: proves auth runs BEFORE validation (a 400 would mean it didn't).
  return req.send({ unexpected: true });
}

const cookie = (token: string) => `${SESSION_COOKIE}=${token}`;

beforeEach(() => {
  vi.clearAllMocks();
  authenticate.mockImplementation(async (token: string) =>
    token === ADMIN_TOKEN ? TEST_ADMIN : token === VIEWER_TOKEN ? TEST_VIEWER : null,
  );
});

describe.each(PROTECTED)("%s %s", (method, path) => {
  it("401 UNAUTHENTICATED without a session (allowed Origin)", async () => {
    const res = await send(method, path, { Origin: TEST_ORIGIN });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("401 for an unknown/expired session token, stale cookie cleared", async () => {
    const res = await send(method, path, { Origin: TEST_ORIGIN, Cookie: cookie("X".repeat(43)) });

    expect(res.status).toBe(401);
    expect(res.headers["set-cookie"]?.[0]).toMatch(/Max-Age=0/);
  });

  it.each([
    ["missing", undefined],
    ["foreign", "https://evil.example"],
  ])("403 CSRF_REJECTED with a %s Origin, before any session lookup", async (_name, origin) => {
    const headers: Record<string, string> = { Cookie: cookie(ADMIN_TOKEN) };
    if (origin !== undefined) headers.Origin = origin;

    const res = await send(method, path, headers);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_REJECTED");
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("admin passes auth (whatever comes next: validation, limiter or handler)", async () => {
    const res = await send(method, path, { Origin: TEST_ORIGIN, Cookie: cookie(ADMIN_TOKEN) });

    expect([401, 403]).not.toContain(res.status);
    expect(authenticate).toHaveBeenCalledWith(ADMIN_TOKEN);
  });
});

describe.each(ADMIN_ROUTES)("%s %s (admin only)", (method, path) => {
  it("403 FORBIDDEN for a viewer, before validation and storage", async () => {
    const res = await send(method, path, { Origin: TEST_ORIGIN, Cookie: cookie(VIEWER_TOKEN) });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
    expect(PG.transaction).not.toHaveBeenCalled();
    expect(PG.writeQuery).not.toHaveBeenCalled();
  });
});

describe.each(VIEWER_ROUTES)("%s %s (viewer+)", (method, path) => {
  it("a viewer passes auth", async () => {
    const res = await send(method, path, { Origin: TEST_ORIGIN, Cookie: cookie(VIEWER_TOKEN) });

    expect([401, 403]).not.toContain(res.status);
  });
});

// GET + viewer+ (live review text, SSE): a safe method, so no Origin check — only the session.
describe("GET /v1/review-events/:id (viewer+, no CSRF check)", () => {
  const path = "/v1/review-events/not-a-uuid";

  it("401 UNAUTHENTICATED without a session", async () => {
    const res = await request(app).get(path);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("a viewer passes auth without an Origin header (reaches validation: 400)", async () => {
    const res = await request(app).get(path).set("Cookie", cookie(VIEWER_TOKEN));

    expect(res.status).toBe(400);
    expect(authenticate).toHaveBeenCalledWith(VIEWER_TOKEN);
  });
});

// Live board (B2): same rule. A malformed Last-Event-ID is a 400 before any Redis access.
describe("GET /v1/board-events (viewer+, no CSRF check)", () => {
  const path = "/v1/board-events";

  it("401 UNAUTHENTICATED without a session", async () => {
    const res = await request(app).get(path).set("Last-Event-ID", "bad");

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("a viewer passes auth without an Origin header (reaches validation: 400)", async () => {
    const res = await request(app).get(path).set("Cookie", cookie(VIEWER_TOKEN)).set("Last-Event-ID", "bad");

    expect(res.status).toBe(400);
    expect(authenticate).toHaveBeenCalledWith(VIEWER_TOKEN);
  });
});

describe("public routes", () => {
  it.each([
    ["get", "/v1/movies?limit=abc"],
    ["get", "/v1/movies/not-a-uuid"],
    ["get", "/v1/review-jobs/not-a-uuid"],
  ] as const)("%s %s needs no session and no Origin (reaches validation: 400)", async (method, path) => {
    const res = await request(app)[method](path);

    expect(res.status).toBe(400);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("POST /v1/knowledge-base/search needs no session or Origin", async () => {
    const res = await request(app).post("/v1/knowledge-base/search").send({ unexpected: true });

    expect(res.status).toBe(400);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("POST /v1/auth/login rejects a foreign Origin, allows none", async () => {
    const foreign = await request(app).post("/v1/auth/login").set("Origin", "https://evil.example").send({});
    expect(foreign.status).toBe(403);
    expect(foreign.body.error.code).toBe("CSRF_REJECTED");

    const none = await request(app).post("/v1/auth/login").send({});
    expect(none.status).toBe(400); // reached validation
  });
});
