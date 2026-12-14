// Runs once in the main Vitest process: brings the test database schema up to date
// with the same migrations the app uses. The test DB itself must already exist
// (createdb movies_test) — tests never create or drop databases.
//
// Migrations run in a CHILD process via scripts/migrate.ts (the same runner as the app DB and
// the kind migration Job), not in-process. In-process, node-pg-migrate loads the .ts migrations
// through jiti inside Vitest's module runner, which failed on an empty database (CI, and locally
// while 1797233377065.ts was pending), and Vitest 5 then crashed while source-mapping the error
// ("code.charCodeAt is not a function"), hiding the cause. The child's output goes straight to
// the terminal, so a failing migration is readable.

import { spawnSync } from "node:child_process";
import { applyIntegrationEnv } from "./integration-env.ts";

export default function setup(): void {
  // Sets PG_DATABASE (must end with _test) etc. in process.env; the child inherits it.
  applyIntegrationEnv();

  const result = spawnSync(process.execPath, ["scripts/migrate.ts", "up"], {
    env: process.env,
    stdio: "inherit",
    timeout: 120_000,
  });

  if (result.error !== undefined) {
    throw new Error(`integration globalSetup: could not run migrations: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `integration globalSetup: migrations failed (exit ${String(result.status)}, signal ${String(result.signal)}); see the output above`,
    );
  }
}
