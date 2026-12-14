-- Up Migration

-- Board ordering (manual card order inside a status column): fractional rank.
-- A card dropped between neighbours gets the midpoint of their ranks, computed by the server
-- from the current DB values (1, 2 → 1.5 → 1.25 …). Unconstrained numeric on purpose: no
-- precision/scale, so a midpoint always exists (numeric(p,s) would round it into a tie; float8
-- runs out of bits after ~50 bisections at one spot). Cost: digits grow ~1 per 3 bisections at
-- one spot. LAB: simplified — production would also rebalance (renumber) a column when ranks
-- get long; here only a metric of the rank length (later step).
--
-- Expand step 1 of 3 (then: backfill script, CREATE INDEX CONCURRENTLY (status, rank, id),
-- CHECK VALIDATE + SET NOT NULL). Deploy-compatible: app code uses explicit column lists
-- (MOVIE_DETAILS_COLUMNS, list SELECT, INSERT), so the running version neither reads nor
-- returns the column; its INSERTs leave rank NULL until the dual-write version is deployed —
-- the backfill runs after that.
-- Locks: ADD COLUMN without a default is catalog-only (no rewrite, no scan of the 1M rows), but
-- still takes ACCESS EXCLUSIVE on movies for a moment; behind a long query it would queue every
-- reader — the runner's lock_timeout = 5s bounds that (fails instead of stalling the API).
--
-- Invariant: a rank is finite. NaN sorts after every number and poisons every midpoint computed
-- from it ('NaN' > 'Infinity' in PostgreSQL, so "< Infinity" also rejects NaN; numeric ±Infinity
-- exists since PG 14). NOT VALID: no scan under the lock; it is enforced at once for new and
-- updated rows. Existing rows are all NULL, which a CHECK accepts; VALIDATE comes with NOT NULL.

ALTER TABLE movies
  ADD COLUMN rank numeric,
  ADD CONSTRAINT movies_rank_finite
    CHECK (rank > '-Infinity'::numeric AND rank < 'Infinity'::numeric) NOT VALID;

-- Down Migration

-- Revert the code that reads/writes rank first. Drops the manual board order (not recoverable;
-- the backfill can recreate the initial created_at order only).
ALTER TABLE movies
  DROP CONSTRAINT movies_rank_finite,
  DROP COLUMN rank;
