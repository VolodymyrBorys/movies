import type { MigrationBuilder } from "node-pg-migrate";

// P3.3 / P3.2 (contract): drop the half-empty DESC keyset index once the ASC one
// (previous migration) serves the keyset query — check first:
//   EXPLAIN SELECT ... FROM movies ORDER BY created_at DESC, id DESC LIMIT 21
//   → Index Scan Backward using movies_created_at_id_asc_idx
// Apply separately from the expand step:  npm run migrate:up -- 1
//
// TS + noTransaction(): DROP INDEX CONCURRENTLY cannot run inside a transaction (see the
// previous migration). It waits for transactions using the index, then removes it without an
// ACCESS EXCLUSIVE lock on movies.
// Down recreates the DESC index CONCURRENTLY (DROP first: a failed build leaves it INVALID).

export function up(pgm: MigrationBuilder): void {
  pgm.noTransaction();
  pgm.sql("DROP INDEX CONCURRENTLY IF EXISTS movies_created_at_id_idx");
}

export function down(pgm: MigrationBuilder): void {
  pgm.noTransaction();
  pgm.sql("DROP INDEX CONCURRENTLY IF EXISTS movies_created_at_id_idx");
  pgm.sql(
    "CREATE INDEX CONCURRENTLY movies_created_at_id_idx ON movies (created_at DESC, id DESC)",
  );
}
