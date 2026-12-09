-- P3.1c step 3 — what a large retention run leaves behind: dead tuples, autovacuum, heap size,
-- reuse of the freed space by new inserts.
--
-- TEST DB ONLY (guard below). Unlike the other P3 scripts this one COMMITS: it truncates
-- cache_invalidation_outbox in movies_test and fills it. Do not run the integration tests
-- between the steps (resetState truncates the table). Three steps, same file:
--
--   psql -d movies_test -X -v step=1 -f scripts/p3-retention-vacuum.sql >  docs/perf/runs/p3-1c-vacuum.txt
--   # wait >= 2 minutes (autovacuum_naptime = 60 s), then:
--   psql -d movies_test -X -v step=2 -f scripts/p3-retention-vacuum.sql >> docs/perf/runs/p3-1c-vacuum.txt
--   psql -d movies_test -X -v step=3 -f scripts/p3-retention-vacuum.sql >> docs/perf/runs/p3-1c-vacuum.txt
--
-- Step 1: 200k old done + 50k recent done rows, VACUUM (clean baseline), then delete the old
--         ones with the retention batch (1000 rows, ORDER BY id, one COMMIT per batch).
-- Step 2: has autovacuum run? dead tuples, size.
-- Step 3: insert 100k new rows: does the heap grow, and in which blocks do new rows land?
-- No extension needed: physical position = block number from ctid.

\set ON_ERROR_STOP on
\pset pager off

DO $$
BEGIN
  IF current_database() NOT LIKE '%\_test' THEN
    RAISE EXCEPTION 'refusing to run on % (database name must end with _test)', current_database();
  END IF;
END $$;

-- Snapshot: size, tuples, (auto)vacuum, physical spread of live rows by age.
\set snapshot 'SELECT pg_stat_force_next_flush(); SELECT now() AS at, pg_size_pretty(pg_relation_size(''cache_invalidation_outbox'')) AS heap, pg_relation_size(''cache_invalidation_outbox'') / 8192 AS heap_blocks, n_live_tup, n_dead_tup, last_vacuum, last_autovacuum, autovacuum_count FROM pg_stat_user_tables WHERE relname = ''cache_invalidation_outbox''; SELECT aggregate_id AS kind, count(*) AS rows, min((ctid::text::point)[0])::int AS first_block, max((ctid::text::point)[0])::int AS last_block FROM cache_invalidation_outbox GROUP BY aggregate_id ORDER BY first_block;'

SELECT :'step' = '1' AS is_step1, :'step' = '2' AS is_step2, :'step' = '3' AS is_step3 \gset

\if :is_step1
\echo '######## Step 1: fill, baseline, retention delete ########'
TRUNCATE cache_invalidation_outbox RESTART IDENTITY;

INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, processed_at)
SELECT 'movie', 'old_done', 'movies.list.invalidate', 1,
       now() - interval '20 days' + g * interval '1 second',
       now() - interval '20 days' + g * interval '1 second',
       now() - interval '20 days' + g * interval '1 second'
FROM generate_series(1, 200000) g;

INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, processed_at)
SELECT 'movie', 'recent_done', 'movies.list.invalidate', 1,
       now() - interval '1 day' + g * interval '1 second',
       now() - interval '1 day' + g * interval '1 second',
       now() - interval '1 day' + g * interval '1 second'
FROM generate_series(1, 50000) g;

VACUUM (ANALYZE) cache_invalidation_outbox;
\echo '== baseline (after manual VACUUM) =='
:snapshot

\echo '== retention: batches of 1000, one COMMIT each (same DELETE as outbox-retention.ts) =='
SELECT clock_timestamp() AS delete_started \gset
DO $$
DECLARE
  n integer;
  total integer := 0;
  batches integer := 0;
BEGIN
  LOOP
    DELETE FROM cache_invalidation_outbox
    WHERE id IN (
      SELECT id FROM cache_invalidation_outbox
      WHERE processed_at < now() - make_interval(days => 7)
      ORDER BY id
      LIMIT 1000
      FOR UPDATE SKIP LOCKED
    );
    GET DIAGNOSTICS n = ROW_COUNT;
    total := total + n;
    batches := batches + 1;
    COMMIT;
    EXIT WHEN n < 1000;
  END LOOP;
  RAISE NOTICE 'deleted % rows in % batches', total, batches;
END $$;
SELECT round(extract(epoch FROM clock_timestamp() - :'delete_started'::timestamptz) * 1000) AS delete_ms;

\echo '== right after the delete =='
:snapshot
\endif

\if :is_step2
\echo '######## Step 2: after waiting for autovacuum ########'
:snapshot
\endif

\if :is_step3
\echo '######## Step 3: 100k new rows — does the heap grow, where do they land? ########'
INSERT INTO cache_invalidation_outbox
  (aggregate_type, aggregate_id, event_type, attempts, created_at, available_at, processed_at)
SELECT 'movie', 'new_done', 'movies.list.invalidate', 1, now(), now(), now()
FROM generate_series(1, 100000);
:snapshot
\endif
