// Runs once in the main Vitest process: brings the test database schema up to date
// with the same migrations the app uses. The test DB itself must already exist
// (createdb movies_test) — tests never create or drop databases.

import { runner } from "node-pg-migrate";
import { applyIntegrationEnv } from "./integration-env.ts";

export default async function setup(): Promise<void> {
  applyIntegrationEnv();

  const { config } = await import("../config/env.ts");
  const pg = config.postgres;

  // Printed here, then rethrown: Vitest 5 crashes while source-mapping a globalSetup error
  // ("code.charCodeAt is not a function") and the real cause (e.g. a failing migration) is lost.
  await runMigrations(pg).catch((error: unknown) => {
    console.error("integration globalSetup: migrations failed:", error);
    throw error;
  });
}

async function runMigrations(
  pg: Awaited<typeof import("../config/env.ts")>["config"]["postgres"],
): Promise<void> {
  await runner({
    databaseUrl: {
      host: pg.primary.host,
      port: pg.primary.port,
      user: pg.primary.user,
      password: pg.primary.password,
      database: pg.database,
      connectionTimeoutMillis: pg.connectTimeoutMs,
      application_name: "movies-integration-tests",
      ...(pg.ssl === "verify-full" ? { ssl: { rejectUnauthorized: true } } : {}),
    },
    dir: "migrations",
    migrationsTable: "pgmigrations",
    direction: "up",
    count: Infinity,
    checkOrder: true,
    // Same transaction mode as scripts/migrate.ts (one transaction per migration).
    singleTransaction: false,
    log: () => {},
  });
}
