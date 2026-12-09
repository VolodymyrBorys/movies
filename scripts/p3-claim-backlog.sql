-- P3.1b — cost of the cache-invalidation claim on a large backlog: ORDER BY id (current code)
-- vs ORDER BY available_at, id (matches cache_invalidation_outbox_pending_idx).
--
--   psql -d movies_test -X -f scripts/p3-claim-backlog.sql > docs/perf/runs/p3-1b-claim-backlog.txt
--
-- TEST DB ONLY (guard below). Everything runs in ONE transaction and ends with ROLLBACK:
-- the synthetic rows, the ANALYZE statistics and the FOR UPDATE row locks all disappear.
-- While it runs, other sessions are not blocked by the inserted rows (uncommitted = invisible).
-- Shape of the rows = movies.repository.ts insert ('movie', <id>, 'movies.list.invalidate').
-- Batch size 25 = src/workers/cache-invalidation.ts batchSize.

\set ON_ERROR_STOP on
\pset pager off

DO $$
BEGIN
  IF current_database() NOT LIKE '%\_test' THEN
    RAISE EXCEPTION 'refusing to run on % (database name must end with _test)', current_database();
  END IF;
END $$;

BEGIN;

-- 200k done rows (what retention would delete) — not in the partial index.
INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, created_at, available_at, processed_at)
SELECT 'movie', gen_random_uuid()::text, 'movies.list.invalidate',
       now() - interval '10 days', now() - interval '10 days', now() - interval '10 days'
FROM generate_series(1, 200000);

-- 100k pending rows. available_at is random within the last hour, so its order differs from
-- id order (as after retries with backoff: available_at is pushed forward on failure).
INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, created_at, available_at)
SELECT 'movie', gen_random_uuid()::text, 'movies.list.invalidate',
       now() - interval '1 hour', now() - random() * interval '1 hour'
FROM generate_series(1, 100000);

ANALYZE cache_invalidation_outbox;

\echo '== sizes inside the transaction =='
SELECT pg_size_pretty(pg_relation_size('cache_invalidation_outbox'))             AS heap,
       pg_size_pretty(pg_relation_size('cache_invalidation_outbox_pending_idx')) AS pending_idx,
       pg_size_pretty(pg_relation_size('cache_invalidation_outbox_pkey'))        AS pkey;

\echo '== A. current code: ORDER BY id =='
EXPLAIN (ANALYZE, BUFFERS, TIMING)
SELECT id
FROM cache_invalidation_outbox
WHERE processed_at IS NULL
  AND dead_lettered_at IS NULL
  AND available_at <= now()
  AND (locked_until IS NULL OR locked_until < now())
ORDER BY id
FOR UPDATE SKIP LOCKED
LIMIT 25;

\echo '== B. candidate fix: ORDER BY available_at, id (index order) =='
EXPLAIN (ANALYZE, BUFFERS, TIMING)
SELECT id
FROM cache_invalidation_outbox
WHERE processed_at IS NULL
  AND dead_lettered_at IS NULL
  AND available_at <= now()
  AND (locked_until IS NULL OR locked_until < now())
ORDER BY available_at, id
FOR UPDATE SKIP LOCKED
LIMIT 25;

ROLLBACK;
