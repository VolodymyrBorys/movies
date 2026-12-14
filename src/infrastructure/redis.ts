import { randomUUID } from "node:crypto";
import { createClient, RedisClient, type RedisClientOptions } from "redis";
import { config } from "../config/env.ts";
import { logger as rootLogger } from "./logger.ts";

const logger = rootLogger.child({ component: "redis" });

export const REDIS_OPTIONS: RedisClientOptions = {
  url: config.redis.url,
  // Spread instead of `username: undefined` because of exactOptionalPropertyTypes.
  ...(config.redis.username !== undefined
    ? { username: config.redis.username }
    : {}),
  ...(config.redis.password !== undefined
    ? { password: config.redis.password }
    : {}),
  // commandsQueueMaxLength: 1000,
  pingInterval: 30_000,
  commandOptions: {
    // P4.3 (docs/progress/redis.md → P4.3): in node-redis 6.x `timeout` alone covers only the
    // wait to be SENT; with disableOfflineQueue and a live socket a command is sent at once,
    // so it never fired — a stalled Redis (`CLIENT PAUSE`) held list reads, PATCH (after its
    // commit) and the rate limiter for the whole stall. `rejectInFlight` also times out the
    // wait for the reply (TimeoutReadError): cache paths fall back to PostgreSQL, the limiter
    // fails closed (503), the immediate invalidation is left to the outbox.
    // A timed-out command may still run on the server later; every command here tolerates
    // that (SET page / SET version / limiter EVALSHA only spends a token).
    // LAB: `rejectInFlight` is @experimental in node-redis 6.4 — re-check on upgrade
    // (redis.test.ts covers the behaviour). 100 ms ≈ 100× a local GET p99: a guess;
    // production would derive it from Redis latency under load.
    timeout: 100,
    rejectInFlight: true,
  },
  disableOfflineQueue: true, // true не дозволяє накопичувати команди, коли клієнт не підключений. Це допомагає не відкладати кеш-операції на невизначений час
  socket: {
    keepAlive: true,
    // cert
    keepAliveInitialDelay: 10_000,
    // tls
    // timeout
    connectTimeout: 3000,
    reconnectStrategy: (retries: number) => {
      // Generate a random jitter between 0 – 100 ms:
      const jitter = Math.floor(Math.random() * 100);
      // Delay is an exponential backoff, (2^retries) * 50 ms, with a
      // maximum value of 3000 ms:
      const delay = Math.min(Math.pow(2, retries) * 50, 3000);
      return delay + jitter;
    },
  },
};

class RedisService {
  client!: ReturnType<typeof createClient>;
  //   private publisher!: ReturnType<typeof createClient>;
  //   private subscriber!: ReturnType<typeof createClient>;

  async start(options: RedisClientOptions = REDIS_OPTIONS) {
    this.client = createClient(options);
    // Emitted on every failed reconnect attempt as well, so expect repeats during an outage.
    this.client.on("error", (err: unknown) => {
      logger.error({ err }, "Redis client error");
    });
    this.client.on("connect", () => {
      logger.info("Redis connecting");
    });
    this.client.on("ready", () => {
      logger.info("Redis ready");
      // Fire-and-forget: the handler must not block connect; the method never rejects.
      void this.bumpListVersionAfterConnect();
    });
    this.client.on("reconnecting", () => {
      logger.warn("Redis reconnecting");
    });

    this.client.on("end", () => {
      logger.info("Redis connection closed");
    });

    await this.client.connect();
    const pong = await this.client.ping();
    if (pong === "PONG") logger.info("Redis connected");
    else throw new Error("Redis is unavailable");
  }

  async destroy() {
    // if (this.subscriber.isOpen) await this.subscriber.quit();
    // if (this.publisher.isOpen) await this.publisher.quit();
    if (this.client.isOpen) await this.client.quit();
    logger.info("Redis connections closed");
  }

  /** Readiness check. With disableOfflineQueue it fails fast while disconnected. */
  async ping(): Promise<void> {
    const pong = await this.client.ping();
    if (pong !== "PONG") throw new Error(`Unexpected PING reply: ${pong}`);
  }

  /** Parsed JSON or null; `unknown`: the caller narrows (or casts with a stated reason). */
  async get(key: string): Promise<unknown> {
    const result = await this.client.get(key);
    if (result === null) return null;
    return JSON.parse(result) as unknown;
  }

  async set(body: unknown, key: string, ttl: number): Promise<void> {
    await this.client.set(key, JSON.stringify(body), {
      expiration: { type: "EX", value: ttl },
    });
  }

  async getMoviesListVersion(): Promise<string> {
    const key = "movies:list:version";

    let value = await this.client.get(key);

    if (value !== null) {
      return value;
    }

    // SET NX: лише один конкурентний запит ініціалізує ключ.
    await this.client.set(key, randomUUID(), { NX: true });

    value = await this.client.get(key);

    if (value === null) {
      throw new Error("Failed to initialize movies:list:version");
    }

    return value;
  }

  /**
   * P4.5 (docs/progress/redis.md → P4.5): after every (re)connect the cache must not trust the
   * list version it finds. A crashed Redis restarts from its last RDB snapshot with an OLD
   * version key and that version's pages (absolute expiry kept) → the list served pre-write
   * data for 61 s after a successful PATCH, and no invalidation was coming (outbox already
   * done). A failover to a lagging replica (P4.6) has the same shape. Every restart and
   * failover drops client connections, so `ready` is the moment to start a new version.
   * Cost: one miss per hot key per (re)connect, also on process start (P4.1: cheap).
   * LAB: simplified — a request in the few ms between `ready` and this SET can still read
   * a restored page; production could gate cache reads until the bump succeeded.
   */
  private async bumpListVersionAfterConnect(): Promise<void> {
    try {
      const version = await this.invalidateMoviesList();
      logger.info({ version }, "Movies list version bumped after Redis (re)connect");
    } catch (err) {
      logger.error(
        { err },
        "Movies list version bump after Redis (re)connect failed; restored pages may be served until their TTL",
      );
    }
  }

  async invalidateMoviesList(): Promise<string> {
    const version = randomUUID();
    await this.client.set("movies:list:version", version);
    return version;
  }
}

export const REDIS = new RedisService();
