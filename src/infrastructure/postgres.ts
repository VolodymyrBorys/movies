import {
  Pool,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from "pg";
import {
  config,
  type PgConnectionConfig,
  type PostgresConfig,
} from "../config/env.ts";
import { Gauge } from "prom-client";
import { logger as rootLogger } from "./logger.ts";
import { metricsRegistry } from "./metrics.ts";

const logger = rootLogger.child({ component: "postgres" });

export interface PoolStats {
  total: number;
  idle: number;
  waiting: number;
}

type PoolName = "write" | "read" | "health-write" | "health-read";

function toPoolConfig(
  conn: PgConnectionConfig,
  pg: PostgresConfig,
  name: PoolName,
): PoolConfig {
  return {
    host: conn.host,
    port: conn.port,
    user: conn.user,
    password: conn.password,
    database: pg.database,
    max: pg.poolMax,
    connectionTimeoutMillis: pg.connectTimeoutMs,
    // lock_timeout (P3.5 drill): without it a waiter on a row lock holds its pooled client
    // for the whole statement_timeout and one hot row starves the pool.
    options: `--statement_timeout=${pg.statementTimeoutMs} --lock_timeout=${pg.lockTimeoutMs}`,
    // Visible in pg_stat_activity: which process and pool a connection belongs to (P3.5:
    // was `movies-api:primary|replica`, so the read pool without a replica and the worker
    // looked like the API's write pool). Fixed values only: postgres_exporter turns it into
    // a label.
    application_name: `${config.serviceName}:${name}`,
    // Spread instead of `ssl: undefined` because of exactOptionalPropertyTypes.
    ...(pg.ssl === "verify-full" ? { ssl: { rejectUnauthorized: true } } : {}),
  };
}

const pg = config.postgres;

export const pgOptionsMaster: PoolConfig = toPoolConfig(
  pg.primary,
  pg,
  "write",
);

// No replica configured => reads go to primary (no replication lag possible).
const readTarget = pg.replica ?? pg.primary;

export const pgOptionsReplica: PoolConfig = toPoolConfig(readTarget, pg, "read");

// Readiness probes (P3.5): one connection per target, outside the app pools.
const healthPoolOptions: Record<"write" | "read", PoolConfig> = {
  write: { ...toPoolConfig(pg.primary, pg, "health-write"), max: 1 },
  read: { ...toPoolConfig(readTarget, pg, "health-read"), max: 1 },
};

export type MovieSort = "asc" | "desc";

/**
 * node-postgres emits "error" on the pool when an IDLE client loses its connection
 * (PostgreSQL restart, pg_terminate_backend, network drop). With no listener, EventEmitter
 * throws → uncaught exception → the whole process exits (seen in a drill, 2026-11-19).
 * The pool has already discarded that client; the next query opens a new connection.
 * Errors on clients in use reach the query/transaction caller instead.
 *
 * Logs code + message only: pg-pool sets `err.client`, and pino's err serializer would
 * copy that Client — including its password — into the log.
 */
function handleIdleClientErrors(pool: Pool, name: PoolName): void {
  pool.on("error", (error: Error) => {
    const code =
      "code" in error && typeof error.code === "string" ? error.code : undefined;

    logger.error(
      { pool: name, code, message: error.message },
      "Idle PostgreSQL client failed; client discarded from pool",
    );
  });
}

export class PgService {
  private writePool!: Pool;
  private readPool!: Pool;
  private readonly healthPools: Partial<Record<"write" | "read", Pool>> = {};

  async start(): Promise<void> {
    this.writePool = new Pool(pgOptionsMaster);
    this.readPool = new Pool(pgOptionsReplica);
    handleIdleClientErrors(this.writePool, "write");
    handleIdleClientErrors(this.readPool, "read");
    await this.writePool.query("select 1 + 1");
    await this.readPool.query("select 1 + 1");
    logger.info("PostgreSQL connected");
  }

  async closeConnection(): Promise<void> {
    if (!this.writePool.ended) {
      await this.writePool.end();
      logger.info({ pool: "write" }, "PostgreSQL pool closed");
    }
    if (!this.readPool.ended) {
      await this.readPool.end();
      logger.info({ pool: "read" }, "PostgreSQL pool closed");
    }
    for (const pool of Object.values(this.healthPools)) {
      if (!pool.ended) await pool.end();
    }
  }

  /** Snapshot of client-side pool state; null before start(). */
  poolStats(): { write: PoolStats; read: PoolStats } | null {
    if (this.writePool === undefined || this.readPool === undefined) return null;

    const stats = (pool: Pool): PoolStats => ({
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount,
    });

    return { write: stats(this.writePool), read: stats(this.readPool) };
  }

  /**
   * Readiness check: "is PostgreSQL reachable", on a dedicated one-connection pool per target
   * — not through the app pools. P3.5 drill: one row lock saturated the write pool and the
   * old ping (through that pool) turned /readyz 503; every pod shares the lock, so all would
   * leave rotation at once and the edge would fail even cache-served reads. Saturation is
   * reported by pg_pool_connections + the PgPoolWaiting alert instead.
   * Created on first use, so only processes that probe (the API) open these connections.
   * LAB: simplified — +2 server connections per API instance; behind PgBouncer the probe
   * would test the bouncer, not PostgreSQL.
   */
  async ping(target: "write" | "read"): Promise<void> {
    let pool = this.healthPools[target];
    if (pool === undefined) {
      pool = new Pool(healthPoolOptions[target]);
      handleIdleClientErrors(pool, target === "write" ? "health-write" : "health-read");
      this.healthPools[target] = pool;
    }
    await pool.query("SELECT 1");
  }

  async writeQuery<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<R>> {
    return this.writePool.query<R>(sql, params);
  }

  async readQuery<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<R>> {
    return this.readPool.query<R>(sql, params);
  }

  async transaction<T>(
    callback: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.writePool.connect();
    let transactionStarted = false;

    try {
      await client.query("BEGIN");
      transactionStarted = true;

      const result = await callback(client);

      await client.query("COMMIT");
      transactionStarted = false;

      return result;
    } catch (error) {
      if (transactionStarted) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          logger.error({ err: rollbackError }, "PostgreSQL rollback failed");
        }
      }

      throw error;
    } finally {
      client.release();
    }
  }
}

export const PG = new PgService();

// Sampled on each scrape from in-memory pool counters (no DB round-trip).
// `waiting > 0` sustained = requests queue for a connection: pool saturation.
// LAB: simplified — this is the client-side view of ONE process; the server-side view
// (pg_stat_activity, max_connections) comes from postgres_exporter in P1.
new Gauge({
  name: "pg_pool_connections",
  help: "node-postgres pool clients by state (total, idle, waiting requests)",
  labelNames: ["pool", "state"] as const,
  registers: [metricsRegistry],
  collect() {
    this.reset();
    const stats = PG.poolStats();
    if (stats === null) return;

    for (const pool of ["write", "read"] as const) {
      for (const state of ["total", "idle", "waiting"] as const) {
        this.set({ pool, state }, stats[pool][state]);
      }
    }
  },
});
