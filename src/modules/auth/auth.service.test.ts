import { describe, expect, it, vi } from "vitest";

// AuthService with in-memory repositories and REAL password functions (wrapped to record
// calls): the login decisions are under test, the SQL is in sessions/users int tests.

vi.mock("../../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});
vi.mock("../../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));

const { AuthService, DUMMY_PASSWORD_HASH } = await import("./auth.service.ts");
const password = await import("./password.ts");
const { hashSessionToken } = await import("./session-token.ts");
type LoginCandidate = import("./users.repository.ts").LoginCandidate;

const PASSWORD = "correct horse battery staple";
const CONFIG = { idleTtlSeconds: 1800, absoluteTtlSeconds: 43200, touchIntervalSeconds: 60 };

async function setup(options: { user?: Partial<LoginCandidate> | null; created?: boolean; upgraded?: boolean } = {}) {
  const user: LoginCandidate | null =
    options.user === null
      ? null
      : {
          id: "u-1",
          email: "bob@example.io",
          role: "admin",
          passwordHash: await password.hashPassword(PASSWORD),
          disabled: false,
          ...options.user,
        };

  const verifyCalls: string[] = [];
  const deps = {
    users: {
      findForLogin: vi.fn(async (_email: string) => user),
      upgradePasswordHash: vi.fn(async () => options.upgraded ?? true),
    },
    sessions: {
      createSession: vi.fn(async (_input: { tokenHash: Buffer; userId: string; verifiedPasswordHash: string; absoluteTtlSeconds: number }) => options.created ?? true),
      findActiveSession: vi.fn(async () => null),
      deleteSession: vi.fn(async () => true),
    },
    verifyPassword: async (candidate: string, stored: string) => {
      verifyCalls.push(stored);
      return password.verifyPassword(candidate, stored);
    },
    hashPassword: vi.fn(password.hashPassword),
    config: CONFIG,
  };
  return { service: new AuthService(deps), deps, user, verifyCalls };
}

describe("DUMMY_PASSWORD_HASH", () => {
  it("is a valid hash with the CURRENT params (else unknown emails time differently)", () => {
    expect(() => password.parsePasswordHash(DUMMY_PASSWORD_HASH)).not.toThrow();
    expect(password.needsRehash(DUMMY_PASSWORD_HASH)).toBe(false);
  });
});

describe("AuthService.login", () => {
  it("success: new session for the verified hash, token returned once, hash stored", async () => {
    const { service, deps, user } = await setup();

    const result = await service.login("  Bob@Example.IO ", PASSWORD);

    expect(deps.users.findForLogin).toHaveBeenCalledWith("bob@example.io");
    expect(result).toMatchObject({ kind: "ok", user: { id: "u-1", email: "bob@example.io", role: "admin" }, maxAgeSeconds: 43200 });
    if (result.kind !== "ok") throw new Error("unreachable");
    const input = deps.sessions.createSession.mock.calls[0]?.[0];
    expect(input?.verifiedPasswordHash).toBe(user?.passwordHash);
    expect(input?.absoluteTtlSeconds).toBe(43200);
    expect(input?.tokenHash.equals(hashSessionToken(result.token))).toBe(true);
    expect(deps.users.upgradePasswordHash).not.toHaveBeenCalled();
  });

  it("issues a different token on every login (no fixation)", async () => {
    const { service } = await setup();
    const a = await service.login("bob@example.io", PASSWORD);
    const b = await service.login("bob@example.io", PASSWORD);
    expect(a.kind === "ok" && b.kind === "ok" && a.token !== b.token).toBe(true);
  });

  it("unknown email: still runs one scrypt verification (against the dummy hash)", async () => {
    const { service, deps, verifyCalls } = await setup({ user: null });

    await expect(service.login("nobody@example.io", PASSWORD)).resolves.toEqual({ kind: "invalid", reason: "unknown_user" });
    expect(verifyCalls).toEqual([DUMMY_PASSWORD_HASH]);
    expect(deps.sessions.createSession).not.toHaveBeenCalled();
  });

  it("wrong password: invalid, no session", async () => {
    const { service, deps, verifyCalls } = await setup();
    await expect(service.login("bob@example.io", "wrong password!!")).resolves.toEqual({ kind: "invalid", reason: "wrong_password" });
    expect(verifyCalls).toHaveLength(1);
    expect(deps.sessions.createSession).not.toHaveBeenCalled();
  });

  it("disabled user with the RIGHT password: invalid after a full verification", async () => {
    const { service, deps, verifyCalls } = await setup({ user: { disabled: true } });
    await expect(service.login("bob@example.io", PASSWORD)).resolves.toEqual({ kind: "invalid", reason: "disabled" });
    expect(verifyCalls).toHaveLength(1);
    expect(deps.sessions.createSession).not.toHaveBeenCalled();
  });

  it("user disabled or password changed between verify and INSERT: invalid", async () => {
    const { service } = await setup({ created: false });
    await expect(service.login("bob@example.io", PASSWORD)).resolves.toEqual({ kind: "invalid", reason: "changed_during_login" });
  });

  it("unreadable stored hash: invalid (logged), never an exception to the client", async () => {
    const { service, deps } = await setup({ user: { passwordHash: "$scrypt$garbage" } });
    await expect(service.login("bob@example.io", PASSWORD)).resolves.toEqual({ kind: "invalid", reason: "broken_hash" });
    expect(deps.sessions.createSession).not.toHaveBeenCalled();
  });

  it("old params: upgrades the hash and binds the session to the NEW hash", async () => {
    const oldHash = await password.hashPassword(PASSWORD, { ln: 10, r: 8, p: 1 });
    const { service, deps } = await setup({ user: { passwordHash: oldHash } });

    await expect(service.login("bob@example.io", PASSWORD)).resolves.toMatchObject({ kind: "ok" });

    const [userId, from, to] = deps.users.upgradePasswordHash.mock.calls[0] as unknown as [string, string, string];
    expect(userId).toBe("u-1");
    expect(from).toBe(oldHash);
    expect(password.needsRehash(to)).toBe(false);
    await expect(password.verifyPassword(PASSWORD, to)).resolves.toBe(true);
    expect(deps.sessions.createSession.mock.calls[0]?.[0].verifiedPasswordHash).toBe(to);
  });

  it("old params, upgrade lost to a concurrent set-password: session bound to the OLD hash", async () => {
    const oldHash = await password.hashPassword(PASSWORD, { ln: 10, r: 8, p: 1 });
    const { service, deps } = await setup({ user: { passwordHash: oldHash }, upgraded: false });

    await service.login("bob@example.io", PASSWORD);
    expect(deps.sessions.createSession.mock.calls[0]?.[0].verifiedPasswordHash).toBe(oldHash);
  });
});

describe("AuthService.authenticate / logout", () => {
  it("look the session up by sha256(token) with the configured TTLs", async () => {
    const { service, deps } = await setup();
    await service.authenticate("TOKEN");
    expect(deps.sessions.findActiveSession).toHaveBeenCalledWith(hashSessionToken("TOKEN"), 1800, 60);

    await service.logout("TOKEN");
    expect(deps.sessions.deleteSession).toHaveBeenCalledWith(hashSessionToken("TOKEN"));
  });
});
