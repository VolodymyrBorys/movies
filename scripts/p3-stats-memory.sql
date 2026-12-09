-- P3.3c — planner statistics for created_at (Finding 2) and shared_buffers vs working set
-- (Finding 3).
--
--   psql -d nebula -X -f scripts/p3-stats-memory.sql > docs/perf/runs/p3-3e-stats-memory.txt
--   # with the buffer cache view (needs owner approval: CREATE EXTENSION pg_buffercache):
--   psql -d nebula -X -v buffercache=1 -f scripts/p3-stats-memory.sql > docs/perf/runs/p3-3e-stats-memory.txt
--
-- Part A changes nothing durable: SET STATISTICS + ANALYZE run in a transaction that ends with
-- ROLLBACK (pg_statistic and the attribute's target return to the previous values). ANALYZE
-- takes SHARE UPDATE EXCLUSIVE on movies: reads and writes continue, autovacuum waits.
-- Part B is read-only (except the optional CREATE EXTENSION).

\set ON_ERROR_STOP on
\pset pager off

-- ============================================================================================
\echo '######## A. n_distinct(created_at): sampling, target, what it changes ########'

SELECT count(DISTINCT created_at) AS actual_distinct, count(*) AS rows,
       round(count(DISTINCT created_at)::numeric / count(*), 4) AS actual_ratio
FROM movies;

BEGIN;

\echo '== A1. default target 100 (30 000-row sample): three ANALYZE runs — sampling noise =='
ANALYZE movies (created_at);
SELECT 'run 1' AS run, n_distinct FROM pg_stats WHERE tablename = 'movies' AND attname = 'created_at';
ANALYZE movies (created_at);
SELECT 'run 2' AS run, n_distinct FROM pg_stats WHERE tablename = 'movies' AND attname = 'created_at';
ANALYZE movies (created_at);
SELECT 'run 3' AS run, n_distinct FROM pg_stats WHERE tablename = 'movies' AND attname = 'created_at';

\echo '== A2. Estimates that depend on n_distinct — target 100 =='
EXPLAIN SELECT created_at, count(*) FROM movies GROUP BY created_at;
EXPLAIN SELECT * FROM movies WHERE created_at = (SELECT max(created_at) FROM movies);

\echo '== A3. target 1000 (300 000-row sample) =='
ALTER TABLE movies ALTER COLUMN created_at SET STATISTICS 1000;
ANALYZE movies (created_at);
SELECT 'target 1000' AS run, n_distinct FROM pg_stats WHERE tablename = 'movies' AND attname = 'created_at';
EXPLAIN SELECT created_at, count(*) FROM movies GROUP BY created_at;
EXPLAIN SELECT * FROM movies WHERE created_at = (SELECT max(created_at) FROM movies);

\echo '== A4. The keyset query does not use n_distinct: plan with target 1000 =='
EXPLAIN SELECT * FROM movies ORDER BY created_at DESC, id DESC LIMIT 21;

ROLLBACK;
SELECT attstattarget AS created_at_target_after_rollback
FROM pg_attribute WHERE attrelid = 'movies'::regclass AND attname = 'created_at';

-- ============================================================================================
\echo '######## B. shared_buffers vs working set ########'

\echo '== B1. Settings and sizes =='
SELECT name, setting, unit FROM pg_settings
WHERE name IN ('shared_buffers', 'effective_cache_size', 'work_mem', 'random_page_cost', 'effective_io_concurrency');
SELECT pg_size_pretty(sum(pg_relation_size(c.oid))) AS all_relations_in_db
FROM pg_class c WHERE c.relkind IN ('r', 'i', 't', 'm');
SELECT c.relname, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_class c
WHERE c.relname IN ('movies', 'movies_pkey', 'movies_created_at_id_asc_idx', 'review_jobs', 'documents')
ORDER BY pg_relation_size(c.oid) DESC;

\echo '== B2. Hit ratio since the last stats reset (blks_read = not in shared_buffers: OS cache or disk) =='
SELECT stats_reset FROM pg_stat_database WHERE datname = current_database();
SELECT relname,
       heap_blks_read, heap_blks_hit,
       round(100.0 * heap_blks_hit / nullif(heap_blks_hit + heap_blks_read, 0), 2) AS heap_hit_pct,
       idx_blks_read, idx_blks_hit,
       round(100.0 * idx_blks_hit / nullif(idx_blks_hit + idx_blks_read, 0), 2) AS idx_hit_pct
FROM pg_statio_user_tables
ORDER BY heap_blks_read + coalesce(idx_blks_read, 0) DESC
LIMIT 8;
SELECT indexrelname, idx_blks_read, idx_blks_hit,
       round(100.0 * idx_blks_hit / nullif(idx_blks_hit + idx_blks_read, 0), 2) AS hit_pct
FROM pg_statio_user_indexes WHERE relname = 'movies';

\echo '== B3. Cold vs warm: one deep-ish range read twice (2nd run should be all hits) =='
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM (SELECT id FROM movies ORDER BY created_at DESC, id DESC OFFSET 300000 LIMIT 20000) s;
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM (SELECT id FROM movies ORDER BY created_at DESC, id DESC OFFSET 300000 LIMIT 20000) s;

\if :{?buffercache}
\echo '== B4. What is in shared_buffers now (pg_buffercache) =='
CREATE EXTENSION IF NOT EXISTS pg_buffercache;
SELECT count(*) FILTER (WHERE relfilenode IS NOT NULL) AS used_buffers,
       count(*) AS total_buffers
FROM pg_buffercache;
SELECT c.relname,
       count(*) AS buffers,
       pg_size_pretty(count(*) * 8192) AS cached,
       round(100.0 * count(*) / nullif(pg_relation_size(c.oid) / 8192, 0), 1) AS pct_of_relation,
       count(*) FILTER (WHERE b.isdirty) AS dirty,
       round(avg(b.usagecount), 2) AS avg_usage
FROM pg_buffercache b
JOIN pg_class c ON b.relfilenode = pg_relation_filenode(c.oid)
WHERE b.reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
GROUP BY c.oid, c.relname
ORDER BY buffers DESC
LIMIT 10;
\else
\echo '(B4 skipped: run with -v buffercache=1 after approving pg_buffercache)'
\endif
