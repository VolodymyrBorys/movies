-- P3.1c — plan of the outbox retention batch: is a new index needed?
--
--   psql -d movies_test -X -f scripts/p3-retention-plan.sql > docs/perf/runs/p3-1c-retention-plan.txt
--
-- TEST DB ONLY (guard below). Two transactions, both end with ROLLBACK; every measured DELETE
-- runs inside a SAVEPOINT and is rolled back to it, so each variant sees the same rows.
-- Measured on cache_invalidation_outbox; message_outbox has the same shape (identity id,
-- published_at instead of processed_at), the conclusion carries over.
--
-- Variants of one batch (LIMIT 1000, retention 7 days, dead-lettered rows never match):
--   V1  ORDER BY id                      — pkey walk, old rows first (id correlates with age)
--   V2  no ORDER BY                      — any path; a seq scan meets old rows first (insert order)
--   V3  ORDER BY processed_at + partial index (processed_at) WHERE processed_at IS NOT NULL
--       (index created inside the transaction, plain CREATE INDEX: measurement only)
-- Scenarios:
--   A  backlog: 200k done rows older than 7 days + 100k recent done + 50 dead-lettered + 1k pending
--   B  steady state after retention: only recent done + dead-lettered + pending (a batch deletes 0)
--
-- Caveats: everything is in the cache after the inserts (compare buffers, not only time);
-- the order of variants is fixed (V1, V2, V3), later ones may profit from hint bits / cache.

\set ON_ERROR_STOP on
\pset pager off

DO $$
BEGIN
  IF current_database() NOT LIKE '%\_test' THEN
    RAISE EXCEPTION 'refusing to run on % (database name must end with _test)', current_database();
  END IF;
END $$;

-- ============================================================================================
\echo '######## Scenario A: backlog of rows older than 7 days ########'
BEGIN;

-- Insert in time order, as production does (ids grow with age).
INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, dead_lettered_at, last_error)
SELECT 'movie', gen_random_uuid()::text, 'unknown.event', 20,
       now() - interval '30 days', now() - interval '30 days', now() - interval '30 days', 'synthetic'
FROM generate_series(1, 50);

INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, processed_at)
SELECT 'movie', gen_random_uuid()::text, 'movies.list.invalidate', 1,
       now() - interval '20 days' + g * interval '1 second',
       now() - interval '20 days' + g * interval '1 second',
       now() - interval '20 days' + g * interval '1 second'
FROM generate_series(1, 200000) g;

INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, processed_at)
SELECT 'movie', gen_random_uuid()::text, 'movies.list.invalidate', 1,
       now() - interval '1 day' + g * interval '0.5 second',
       now() - interval '1 day' + g * interval '0.5 second',
       now() - interval '1 day' + g * interval '0.5 second'
FROM generate_series(1, 100000) g;

INSERT INTO cache_invalidation_outbox (aggregate_type, aggregate_id, event_type)
SELECT 'movie', gen_random_uuid()::text, 'movies.list.invalidate'
FROM generate_series(1, 1000);

ANALYZE cache_invalidation_outbox;

SELECT count(*) FILTER (WHERE processed_at < now() - interval '7 days') AS to_delete,
       count(*) FILTER (WHERE processed_at >= now() - interval '7 days') AS recent_done,
       count(*) FILTER (WHERE dead_lettered_at IS NOT NULL)              AS dead_lettered,
       count(*) FILTER (WHERE processed_at IS NULL AND dead_lettered_at IS NULL) AS pending,
       pg_size_pretty(pg_relation_size('cache_invalidation_outbox'))     AS heap
FROM cache_invalidation_outbox;

\echo '== A.V1 ORDER BY id =='
SAVEPOINT s;
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM cache_invalidation_outbox
WHERE id IN (
  SELECT id FROM cache_invalidation_outbox
  WHERE processed_at < now() - interval '7 days'
  ORDER BY id
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
);
ROLLBACK TO SAVEPOINT s;

\echo '== A.V2 no ORDER BY =='
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM cache_invalidation_outbox
WHERE id IN (
  SELECT id FROM cache_invalidation_outbox
  WHERE processed_at < now() - interval '7 days'
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
);
ROLLBACK TO SAVEPOINT s;

\echo '== A.V3 ORDER BY processed_at + partial index =='
CREATE INDEX p3_retention_probe_idx ON cache_invalidation_outbox (processed_at)
  WHERE processed_at IS NOT NULL;
ANALYZE cache_invalidation_outbox;
SELECT pg_size_pretty(pg_relation_size('p3_retention_probe_idx')) AS probe_idx_size;
SAVEPOINT s2;
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM cache_invalidation_outbox
WHERE id IN (
  SELECT id FROM cache_invalidation_outbox
  WHERE processed_at < now() - interval '7 days'
  ORDER BY processed_at
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
);
ROLLBACK TO SAVEPOINT s2;

ROLLBACK;

-- ============================================================================================
\echo '######## Scenario B: steady state, nothing older than 7 days ########'
BEGIN;

INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, dead_lettered_at, last_error)
SELECT 'movie', gen_random_uuid()::text, 'unknown.event', 20,
       now() - interval '30 days', now() - interval '30 days', now() - interval '30 days', 'synthetic'
FROM generate_series(1, 50);

INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, processed_at)
SELECT 'movie', gen_random_uuid()::text, 'movies.list.invalidate', 1,
       now() - interval '1 day' + g * interval '0.5 second',
       now() - interval '1 day' + g * interval '0.5 second',
       now() - interval '1 day' + g * interval '0.5 second'
FROM generate_series(1, 100000) g;

INSERT INTO cache_invalidation_outbox (aggregate_type, aggregate_id, event_type)
SELECT 'movie', gen_random_uuid()::text, 'movies.list.invalidate'
FROM generate_series(1, 1000);

ANALYZE cache_invalidation_outbox;

\echo '== B.V1 ORDER BY id =='
SAVEPOINT s;
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM cache_invalidation_outbox
WHERE id IN (
  SELECT id FROM cache_invalidation_outbox
  WHERE processed_at < now() - interval '7 days'
  ORDER BY id
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
);
ROLLBACK TO SAVEPOINT s;

\echo '== B.V2 no ORDER BY =='
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM cache_invalidation_outbox
WHERE id IN (
  SELECT id FROM cache_invalidation_outbox
  WHERE processed_at < now() - interval '7 days'
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
);
ROLLBACK TO SAVEPOINT s;

\echo '== B.V3 ORDER BY processed_at + partial index =='
CREATE INDEX p3_retention_probe_idx ON cache_invalidation_outbox (processed_at)
  WHERE processed_at IS NOT NULL;
ANALYZE cache_invalidation_outbox;
SAVEPOINT s2;
EXPLAIN (ANALYZE, BUFFERS)
DELETE FROM cache_invalidation_outbox
WHERE id IN (
  SELECT id FROM cache_invalidation_outbox
  WHERE processed_at < now() - interval '7 days'
  ORDER BY processed_at
  LIMIT 1000
  FOR UPDATE SKIP LOCKED
);
ROLLBACK TO SAVEPOINT s2;

ROLLBACK;
