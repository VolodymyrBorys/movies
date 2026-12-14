-- Up Migration

-- Board rank contract, step 5a of 2 (5b: 1797237973393_movies_rank_set_not_null.sql).
-- Run only after the backfill left no NULL rank (scripts/backfill-movie-rank.ts, removed in the
-- same commit; app DB done 2026-12-14). Decisions: docs/progress/postgres.md → "Board rank".
--
-- DEFAULT: an INSERT without rank (seed-movies.sql, pgbench, the insertMovie test helper, psql,
-- an API pod still on a pre-dual-write image) gets the "top of the column" rank instead of NULL.
-- Same expression as TOP_OF_COLUMN_RANK_SQL in movies.repository.ts. A volatile default is
-- evaluated per row at INSERT; ADD/SET DEFAULT does not touch existing rows (catalog only).
--
-- CHECK NOT VALID: catalog only, no scan under the ACCESS EXCLUSIVE lock (runner lock_timeout 5s
-- bounds the wait); enforced at once for every new and updated row. 5b validates it (scan under
-- SHARE UPDATE EXCLUSIVE, reads and writes keep running) so SET NOT NULL can skip its own scan.

ALTER TABLE movies
  ALTER COLUMN rank SET DEFAULT (-extract(epoch FROM clock_timestamp())),
  ADD CONSTRAINT movies_rank_not_null CHECK (rank IS NOT NULL) NOT VALID;

-- Down Migration

ALTER TABLE movies
  DROP CONSTRAINT movies_rank_not_null,
  ALTER COLUMN rank DROP DEFAULT;
