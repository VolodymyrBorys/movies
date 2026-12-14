-- Up Migration

-- Board rank contract, step 5b of 2 (after 5a: 1797237973392_movies_rank_not_null_check.sql).
-- A separate migration (= separate transaction) so 5a's ACCESS EXCLUSIVE is not held through
-- the validation scan.
--
-- VALIDATE CONSTRAINT scans movies under SHARE UPDATE EXCLUSIVE (reads and writes continue).
-- It fails (23514) if any NULL / non-finite rank exists → the migration rolls back, nothing is
-- half-applied: run the backfill again and retry.
-- SET NOT NULL then takes ACCESS EXCLUSIVE but skips the full-table scan because a validated
-- CHECK (rank IS NOT NULL) already proves it (PG 12+). The lock is held to COMMIT, right after.
-- The CHECK is redundant once the column is NOT NULL → dropped.

ALTER TABLE movies VALIDATE CONSTRAINT movies_rank_finite;
ALTER TABLE movies VALIDATE CONSTRAINT movies_rank_not_null;
ALTER TABLE movies ALTER COLUMN rank SET NOT NULL;
ALTER TABLE movies DROP CONSTRAINT movies_rank_not_null;

-- Down Migration

-- Back to the state after 5a (movies_rank_finite stays validated: harmless).
ALTER TABLE movies
  ALTER COLUMN rank DROP NOT NULL,
  ADD CONSTRAINT movies_rank_not_null CHECK (rank IS NOT NULL) NOT VALID;
