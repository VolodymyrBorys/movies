import type { MigrationBuilder } from "node-pg-migrate";

// P3.3 / P3.2 (expand): keyset index in ASCENDING key order.
//
// Why: rows arrive in created_at order (newest last). In (created_at DESC, id DESC) every new
// key is the smallest → leftmost leaf → 50/50 page splits → ~50% leaf density for good
// (nebula: 69 MB, 50.7%). In (created_at, id) new keys go to the rightmost leaf → 90/10 splits
// → ~90% (P3.3b: 38.6 MB per 1M rows, stays dense; REINDEX of the DESC index only helps until
// the next ~10% of rows). ORDER BY created_at DESC, id DESC is served by an Index Scan Backward,
// no app change.
//
// TS, not SQL — exception to the SQL-only convention (owner, 2026-12-09): node-pg-migrate runs
// every .sql migration inside a transaction, and CREATE INDEX CONCURRENTLY cannot run in one.
// noTransaction(): each pgm.sql() below is a separate statement in autocommit.
//
// Locks: CONCURRENTLY takes SHARE UPDATE EXCLUSIVE — reads and writes to movies continue; it
// waits for transactions older than each build phase. scripts/migrate.ts sets lock_timeout=5s:
// a long transaction makes it fail and leave an INVALID index behind. Hence the DROP first: a
// rerun removes that leftover instead of skipping it (IF NOT EXISTS would keep the invalid one).
// Contract step (drop the DESC index): next migration — apply it separately, after EXPLAIN shows
// the keyset query on this index:  npm run migrate:up -- 1

export function up(pgm: MigrationBuilder): void {
  pgm.noTransaction();
  pgm.sql("DROP INDEX CONCURRENTLY IF EXISTS movies_created_at_id_asc_idx");
  pgm.sql("CREATE INDEX CONCURRENTLY movies_created_at_id_asc_idx ON movies (created_at, id)");
}

export function down(pgm: MigrationBuilder): void {
  pgm.noTransaction();
  pgm.sql("DROP INDEX CONCURRENTLY IF EXISTS movies_created_at_id_asc_idx");
}
