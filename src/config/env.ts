import { z } from "zod";

// Reads process.env for the app core; the rest of the app imports `config`.
// The optional RAG section (Gemini/Qdrant) lives in ./rag.ts so RAG scripts don't need PG_*.
// Loading `.env` is NOT done here: in development `node --env-file-if-exists=.env`
// fills process.env; in production the platform injects variables.
//
// LAB: simplified — production would often also support `*_PASSWORD_FILE`
// (Docker/K8s secrets mounted as files) so secrets don't live in the process env.

const port = z.coerce.number().int().min(1).max(65_535);
const positiveInt = z.coerce.number().int().positive();
const nonEmpty = z.string().min(1);

const LOG_LEVELS = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;

const SERVICE_NAMES = ["movies-api", "movies-worker", "movies-cli", "movies-mcp"] as const;

const LOG_DESTINATIONS = ["stdout", "stderr"] as const;

// Must stay below the 15 s forced-exit timer in server.ts (delay counts toward it).
const MAX_SHUTDOWN_DELAY_MS = 10_000;

const redisUrl = z.string().refine(
  (value) => {
    try {
      const { protocol } = new URL(value);
      return protocol === "redis:" || protocol === "rediss:";
    } catch {
      return false;
    }
  },
  { message: "must be a redis:// or rediss:// URL" },
);

const EnvSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),

    // Which process this is: `service` in logs and metrics. An enum, not free text: the value
    // becomes a metric label. `npm run worker` sets movies-worker; CLI scripts that write
    // data (`npm run ingest:documents`) set movies-cli so their logs aren't taken for the API's.
    // `npm run mcp` (P8.7) sets movies-mcp.
    SERVICE_NAME: z.enum(SERVICE_NAMES).default("movies-api"),
    PORT: port.default(3000),
    // Worker process only (P5.5): its /metrics endpoint (the worker has no API server).
    WORKER_METRICS_PORT: port.default(3002),
    LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
    // stderr for the MCP stdio server (P8.7): there stdout carries JSON-RPC only, and one
    // log line on it breaks the protocol for the client.
    LOG_DESTINATION: z.enum(LOG_DESTINATIONS).default("stdout"),
    // Time between "not ready" and closing the HTTP server, so a load balancer /
    // Kubernetes endpoints stop routing new requests first. 0 for local runs.
    SHUTDOWN_DELAY_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(MAX_SHUTDOWN_DELAY_MS)
      .default(0),

    REDIS_URL: redisUrl.default("redis://localhost:6379"),
    REDIS_USERNAME: nonEmpty.optional(),
    REDIS_PASSWORD: nonEmpty.optional(),

    PG_DATABASE: nonEmpty,
    PG_PRIMARY_HOST: nonEmpty,
    PG_PRIMARY_PORT: port.default(5432),
    PG_PRIMARY_USER: z.string().optional(),
    PG_PRIMARY_PASSWORD: z.string().optional(),

    // Optional replica: set all of HOST/USER/PASSWORD or none.
    PG_REPLICA_HOST: nonEmpty.optional(),
    PG_REPLICA_PORT: port.default(5432),
    PG_REPLICA_USER: z.string().optional(),
    PG_REPLICA_PASSWORD: z.string().optional(),

    // Tuning defaults match the previous hardcoded values.
    PG_POOL_MAX: positiveInt.default(10),
    PG_STATEMENT_TIMEOUT_MS: positiveInt.default(2_000),
    // P3.5: a statement waiting on a lock fails fast (55P03) instead of holding a pooled
    // client until statement_timeout. 500 ms ≫ the normal wait behind a short transaction.
    PG_LOCK_TIMEOUT_MS: positiveInt.default(500),
    PG_CONNECT_TIMEOUT_MS: positiveInt.default(5_000),
    PG_SSL: z.enum(["disable", "verify-full"]).default("disable"),
  })
  .superRefine((env, ctx) => {
    const replica = [
      env.PG_REPLICA_HOST,
      env.PG_REPLICA_USER,
      env.PG_REPLICA_PASSWORD,
    ];
    const setCount = replica.filter((v) => v !== undefined).length;
    if (setCount !== 0 && setCount !== replica.length) {
      ctx.addIssue({
        code: "custom",
        path: ["PG_REPLICA_*"],
        message:
          "set PG_REPLICA_HOST, PG_REPLICA_USER and PG_REPLICA_PASSWORD together, or none of them",
      });
    }
    if (env.NODE_ENV === "production" && env.PG_SSL !== "verify-full") {
      ctx.addIssue({
        code: "custom",
        path: ["PG_SSL"],
        message: "must be verify-full in production",
      });
    }
  });

export type NodeEnv = "development" | "test" | "production";
export type PgSslMode = "disable" | "verify-full";
export type LogLevel = (typeof LOG_LEVELS)[number];
export type ServiceName = (typeof SERVICE_NAMES)[number];
export type LogDestination = (typeof LOG_DESTINATIONS)[number];

export interface WorkerConfig {
  readonly metricsPort: number;
}

export interface ServerConfig {
  readonly port: number;
  readonly shutdownDelayMs: number;
}

export interface LogConfig {
  readonly level: LogLevel;
  readonly destination: LogDestination;
}

export interface RedisConfig {
  readonly url: string;
  readonly username: string | undefined;
  readonly password: string | undefined;
}

export interface PgConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string | undefined;
  readonly password: string | undefined;
}

export interface PostgresConfig {
  readonly database: string;
  readonly primary: PgConnectionConfig;
  /** null => reads go to primary (local dev without a replica). */
  readonly replica: PgConnectionConfig | null;
  readonly poolMax: number;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly ssl: PgSslMode;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly serviceName: ServiceName;
  readonly server: ServerConfig;
  readonly worker: WorkerConfig;
  readonly log: LogConfig;
  readonly postgres: PostgresConfig;
  readonly redis: RedisConfig;
}

export function loadConfig(source: NodeJS.ProcessEnv): AppConfig {
  const result = EnvSchema.safeParse(source);

  if (!result.success) {
    // Variable names and messages only. Never include values: they may be secrets.
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const env = result.data;

  // Same "set" rule as the superRefine above (!== undefined): an empty password is a valid
  // value (local trust auth). A truthiness check here silently dropped the replica when
  // PG_REPLICA_PASSWORD was empty — reads went to the primary with no error (P3.6b preflight).
  const replica: PgConnectionConfig | null =
    env.PG_REPLICA_HOST !== undefined &&
    env.PG_REPLICA_USER !== undefined &&
    env.PG_REPLICA_PASSWORD !== undefined
      ? Object.freeze({
          host: env.PG_REPLICA_HOST,
          port: env.PG_REPLICA_PORT,
          user: env.PG_REPLICA_USER,
          password: env.PG_REPLICA_PASSWORD,
        })
      : null;

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    serviceName: env.SERVICE_NAME,
    server: Object.freeze({
      port: env.PORT,
      shutdownDelayMs: env.SHUTDOWN_DELAY_MS,
    }),
    worker: Object.freeze({ metricsPort: env.WORKER_METRICS_PORT }),
    log: Object.freeze({ level: env.LOG_LEVEL, destination: env.LOG_DESTINATION }),
    redis: Object.freeze({
      url: env.REDIS_URL,
      username: env.REDIS_USERNAME,
      password: env.REDIS_PASSWORD,
    }),
    postgres: Object.freeze({
      database: env.PG_DATABASE,
      primary: Object.freeze({
        host: env.PG_PRIMARY_HOST,
        port: env.PG_PRIMARY_PORT,
        user: env.PG_PRIMARY_USER,
        password: env.PG_PRIMARY_PASSWORD,
      }),
      replica,
      poolMax: env.PG_POOL_MAX,
      statementTimeoutMs: env.PG_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: env.PG_LOCK_TIMEOUT_MS,
      connectTimeoutMs: env.PG_CONNECT_TIMEOUT_MS,
      ssl: env.PG_SSL,
    }),
  });
}

export const config: AppConfig = loadConfig(process.env);
