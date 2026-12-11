import { createServer, type Server, type Socket } from "node:net";
import { createClient, TimeoutReadError } from "redis";
import { afterEach, describe, expect, it, vi } from "vitest";

// P4.3 regression: a Redis that keeps the connection open but stops answering (drill:
// `CLIENT PAUSE`) held every command for the whole stall, because node-redis 6.x applies
// `timeout` only to the wait to be sent unless `rejectInFlight` is set.

vi.mock("./logger.ts", () => {
  const child = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { child: () => child } };
});

// env.ts builds `config` from process.env at import time.
vi.stubEnv("PG_DATABASE", "movies");
vi.stubEnv("PG_PRIMARY_HOST", "localhost");

const { REDIS_OPTIONS } = await import("./redis.ts");

describe("REDIS_OPTIONS", () => {
  it("times out the wait for a reply, not only the wait to be sent", () => {
    expect(REDIS_OPTIONS.commandOptions).toMatchObject({ timeout: 100, rejectInFlight: true });
    expect(REDIS_OPTIONS.disableOfflineQueue).toBe(true);
  });
});

/**
 * Minimal RESP server: answers `+OK` to every command (connect handshake) until `mute()`,
 * then reads and never answers — a stalled but connected Redis. Needs local port binding
 * (blocked in the assistant sandbox: `listen EPERM`; run by the owner).
 */
function stallingRedis(): Promise<{ server: Server; port: number; mute: () => void }> {
  let muted = false;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      if (muted) return;
      // One top-level RESP array per command; handshake args are plain ASCII.
      const commands = chunk.toString("latin1").match(/(?:^|\r\n)\*\d+\r\n/g)?.length ?? 0;
      socket.write("+OK\r\n".repeat(commands));
    });
  });
  server.on("close", () => sockets.forEach((s) => s.destroy()));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no TCP address"));
        return;
      }
      resolve({ server, port: address.port, mute: () => { muted = true; } });
    });
  });
}

describe("command against a stalled Redis", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it("rejects with TimeoutReadError after the command timeout instead of waiting", async () => {
    const { server, port, mute } = await stallingRedis();
    const client = createClient({ ...REDIS_OPTIONS, url: `redis://127.0.0.1:${port}` });
    client.on("error", () => {});
    cleanup = async () => {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    await client.connect();
    mute();

    const started = performance.now();
    // instanceof, not error.name: node-redis 6.4 does not set `name` on its error classes
    // ("Error"). TimeoutReadError = sent but no reply; TimeoutError would mean never sent.
    const outcome = await client.get("movies:list:version").then(
      () => "resolved",
      (error: unknown) => (error instanceof TimeoutReadError ? "TimeoutReadError" : String(error)),
    );
    const elapsed = performance.now() - started;

    expect(outcome).toBe("TimeoutReadError");
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(1000);
    // The connection stays usable for the client: no reconnect was needed to fail fast.
    expect(client.isOpen).toBe(true);
  });
});
