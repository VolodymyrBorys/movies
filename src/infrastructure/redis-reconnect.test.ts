import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// P4.5 regression: after a crash Redis restarted from its RDB snapshot with an old
// `movies:list:version` and served pre-write list pages for 61 s. The client now starts a new
// version on every `ready` (initial connect and each reconnect). No network: `redis` is mocked.

const { state, logError, logInfo } = vi.hoisted(() => ({
  state: {
    sets: [] as Array<{ key: string; value: string }>,
    failSet: false,
    client: undefined as EventEmitter | undefined,
  },
  logError: vi.fn(),
  logInfo: vi.fn(),
}));

vi.mock("redis", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    createClient: () => {
      const client = Object.assign(new Emitter(), {
        isOpen: false,
        // Plain async functions, not vi.fn(): Vitest spies attach handlers to returned
        // promises and would hide an unhandled rejection (CLAUDE.md → Verification).
        async connect() {
          client.isOpen = true;
          client.emit("connect");
          client.emit("ready");
        },
        async ping() {
          return "PONG";
        },
        async set(key: string, value: string) {
          if (state.failSet) throw new Error("OOM command not allowed");
          state.sets.push({ key, value });
          return "OK";
        },
        async quit() {
          client.isOpen = false;
        },
      });
      state.client = client;
      return client;
    },
  };
});

vi.mock("./logger.ts", () => {
  const child = { info: logInfo, warn: vi.fn(), error: logError };
  return { logger: { child: () => child } };
});

vi.stubEnv("PG_DATABASE", "movies");
vi.stubEnv("PG_PRIMARY_HOST", "localhost");

const { REDIS } = await import("./redis.ts");

/** Lets the fire-and-forget handler run to completion. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
  state.sets.length = 0;
  state.failSet = false;
  unhandled.length = 0;
  logError.mockClear();
  process.on("unhandledRejection", onUnhandled);
});

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
});

describe("list version bump on Redis (re)connect", () => {
  it("starts a new list version on connect and again on every reconnect", async () => {
    await REDIS.start();
    await settle();
    expect(state.sets).toHaveLength(1);
    expect(state.sets[0]?.key).toBe("movies:list:version");

    // Reconnect after a restart / failover: node-redis emits `ready` again.
    state.client?.emit("ready");
    await settle();

    expect(state.sets).toHaveLength(2);
    expect(state.sets[1]?.key).toBe("movies:list:version");
    expect(state.sets[1]?.value).not.toBe(state.sets[0]?.value);
  });

  it("a failed bump is logged, never thrown or left unhandled, and start() still succeeds", async () => {
    state.failSet = true;
    await expect(REDIS.start()).resolves.toBeUndefined();
    state.client?.emit("ready");
    await settle();
    await settle();

    expect(state.sets).toHaveLength(0);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining("bump after Redis (re)connect failed"),
    );
    expect(unhandled).toEqual([]);
  });
});
