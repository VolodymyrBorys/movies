-- P3.1a — outbox table health (read-only: SELECT / SHOW / plain EXPLAIN, nothing is written or locked).
--
--   psql -d nebula -X -f scripts/p3-outbox-health.sql > docs/perf/runs/p3-1a-outbox-health.txt
--
-- Run against the PRIMARY (the statistics views are per instance; a replica has its own).
-- EXPLAIN without ANALYZE: the claim queries use FOR UPDATE, ANALYZE would execute and lock rows.

\pset pager off
\timing off
SELECT now() AS run_at, version();

\echo '== 1. Size: heap, indexes, TOAST =='
SELECT c.relname,
       pg_size_pretty(pg_relation_size(c.oid))       AS heap,
       pg_size_pretty(pg_indexes_size(c.oid))        AS indexes,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total,
       c.reltuples::bigint                           AS reltuples_estimate
FROM pg_class c
WHERE c.relname IN ('cache_invalidation_outbox', 'message_outbox')
ORDER BY c.relname;

\echo '== 2. Rows by state (exact counts) =='
SELECT 'cache_invalidation_outbox' AS tbl,
       count(*) FILTER (WHERE processed_at IS NULL AND dead_lettered_at IS NULL) AS pending,
       count(*) FILTER (WHERE processed_at IS NOT NULL)                          AS done,
       count(*) FILTER (WHERE dead_lettered_at IS NOT NULL)                      AS dead_lettered,
       min(created_at) AS oldest, max(created_at) AS newest,
       count(*) FILTER (WHERE processed_at < now() - interval '7 days')          AS done_older_7d
FROM cache_invalidation_outbox
UNION ALL
SELECT 'message_outbox',
       count(*) FILTER (WHERE published_at IS NULL AND dead_lettered_at IS NULL),
       count(*) FILTER (WHERE published_at IS NOT NULL),
       count(*) FILTER (WHERE dead_lettered_at IS NOT NULL),
       min(created_at), max(created_at),
       count(*) FILTER (WHERE published_at < now() - interval '7 days')
FROM message_outbox;

\echo '== 3. Activity, dead tuples, (auto)vacuum/analyze =='
SELECT relname, n_live_tup, n_dead_tup,
       n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del,
       last_vacuum, last_autovacuum, autovacuum_count,
       last_analyze, last_autoanalyze, autoanalyze_count
FROM pg_stat_user_tables
WHERE relname IN ('cache_invalidation_outbox', 'message_outbox')
ORDER BY relname;

\echo '== 4. Index sizes and usage =='
SELECT relname AS tbl, indexrelname AS idx,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size,
       idx_scan, idx_tup_read, idx_tup_fetch
FROM pg_stat_user_indexes
WHERE relname IN ('cache_invalidation_outbox', 'message_outbox')
ORDER BY relname, indexrelname;

\echo '== 5. Autovacuum settings (global + per-table overrides) =='
SELECT name, setting, unit
FROM pg_settings
WHERE name IN ('autovacuum', 'autovacuum_naptime',
               'autovacuum_vacuum_threshold', 'autovacuum_vacuum_scale_factor',
               'autovacuum_vacuum_insert_threshold', 'autovacuum_vacuum_insert_scale_factor',
               'autovacuum_analyze_threshold', 'autovacuum_analyze_scale_factor',
               'shared_buffers', 'work_mem', 'maintenance_work_mem')
ORDER BY name;
SELECT relname, reloptions
FROM pg_class
WHERE relname IN ('cache_invalidation_outbox', 'message_outbox');

\echo '== 6. Claim plans (EXPLAIN only, same predicates/order as the code) =='
\echo '-- cache-invalidation worker: src/workers/cache-invalidation.ts claimBatch (ORDER BY id)'
EXPLAIN (COSTS, VERBOSE OFF)
SELECT id
FROM cache_invalidation_outbox
WHERE processed_at IS NULL
  AND dead_lettered_at IS NULL
  AND available_at <= now()
  AND (locked_until IS NULL OR locked_until < now())
ORDER BY id
FOR UPDATE SKIP LOCKED
LIMIT 100;

\echo '-- outbox relay: src/workers/outbox-relay.ts (ORDER BY available_at, id)'
EXPLAIN (COSTS, VERBOSE OFF)
SELECT id
FROM message_outbox
WHERE published_at IS NULL
  AND dead_lettered_at IS NULL
  AND available_at <= now()
  AND (locked_until IS NULL OR locked_until < now())
ORDER BY available_at, id
FOR UPDATE SKIP LOCKED
LIMIT 100;
