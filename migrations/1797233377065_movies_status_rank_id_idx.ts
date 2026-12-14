import type { MigrationBuilder } from "node-pg-migrate";

// Board ordering, step 4 (after the rank backfill): index for one status column in rank order.
//
// Queries it serves (board read + move, next step):
//   WHERE status = $1 [AND (rank, id) > ($2, $3)] ORDER BY rank, id LIMIT $n   — keyset page
//   SELECT min(rank) FROM movies WHERE status = $1                             — "move to top"
// id: keyset tie-breaker — equal ranks are possible (two writers at the same microsecond / the
// same midpoint), and ORDER BY rank, id must be total for the cursor to never skip or repeat.
// Ascending: the board reads top → bottom = rank ASC; no DESC query exists.
//
// Not partial (WHERE rank IS NOT NULL): after the NOT NULL step it would equal the full index;
// not covering (INCLUDE title, version): an index-only scan needs all-visible pages, and every
// board move rewrites a row — measure first (EXPLAIN (ANALYZE, BUFFERS) of a column page).
//
// Built AFTER the backfill on purpose: rank not yet indexed during the backfill → its 1M
// UPDATEs don't also insert 1M entries here (and can be HOT where a page has room).
//
// Hypothesis to measure (pgstatindex), not a claim: new cards and "move to top" take the
// smallest rank of their status → inserts at the left edge of that status's key range → 50/50
// leaf splits there (the P3.3 DESC-index effect, per status), so leaf density near the top of
// each column may sink toward ~50%.
//
// TS, not SQL (owner exception 2026-12-09): CREATE INDEX CONCURRENTLY cannot run in a
// transaction; noTransaction() → each pgm.sql() below is its own autocommit statement.
// Locks: SHARE UPDATE EXCLUSIVE — reads and writes to movies continue; the build waits for
// older transactions at each phase. scripts/migrate.ts sets lock_timeout=5s: a long transaction
// fails the build and leaves an INVALID index → DROP first, so a rerun removes the leftover
// (IF NOT EXISTS would keep the invalid one). Check after: indisvalid in pg_index.

export function up(pgm: MigrationBuilder): void {
  pgm.noTransaction();
  pgm.sql("DROP INDEX CONCURRENTLY IF EXISTS movies_status_rank_id_idx");
  pgm.sql("CREATE INDEX CONCURRENTLY movies_status_rank_id_idx ON movies (status, rank, id)");
}

// Revert the board read/move code first: without the index its queries scan the table.
export function down(pgm: MigrationBuilder): void {
  pgm.noTransaction();
  pgm.sql("DROP INDEX CONCURRENTLY IF EXISTS movies_status_rank_id_idx");
}
