-- P3.3d — why an index-only scan visits the heap: visibility map, autovacuum thresholds,
-- and the effect of one VACUUM.
--
--   psql -d nebula -X -f scripts/p3-vacuum-vm.sql > docs/perf/runs/p3-3f-vacuum-vm.txt
--
-- Writes: one `VACUUM (VERBOSE) movies` — maintenance only (no data change). SHARE UPDATE
-- EXCLUSIVE lock: reads and writes continue; it reads the pages that are not all-visible
-- (~22% of 338 MB per P3.3a) and sets their visibility-map bits. VERBOSE output goes to
-- stderr as INFO lines — run with 2>&1 if you want it in the file.
-- An index-only scan needs the heap only for pages whose all-visible bit is NOT set: it cannot
-- tell from the index whether the row version is visible to its snapshot.

\set ON_ERROR_STOP on
\pset pager off

\echo '== 1. Autovacuum view of movies: activity since the last (auto)vacuum / analyze =='
SELECT n_live_tup, n_dead_tup, n_mod_since_analyze, n_ins_since_vacuum,
       last_vacuum, last_autovacuum, last_analyze, last_autoanalyze,
       vacuum_count, autovacuum_count
FROM pg_stat_user_tables WHERE relname = 'movies';
SELECT 50 + 0.2 * reltuples   AS dead_tuples_to_trigger_vacuum,
       1000 + 0.2 * reltuples AS inserts_to_trigger_vacuum,
       50 + 0.1 * reltuples   AS changes_to_trigger_analyze
FROM pg_class WHERE relname = 'movies';

\echo '== 2. Pages NOT all-visible before VACUUM (pgstattuple_approx scans only those) =='
SELECT round(scanned_percent::numeric, 2) AS not_all_visible_pct,
       dead_tuple_count, round(approx_free_percent::numeric, 2) AS free_pct
FROM pgstattuple_approx('movies');

\echo '== 3. Index-only scan before VACUUM =='
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM (SELECT id FROM movies ORDER BY created_at DESC, id DESC OFFSET 300000 LIMIT 20000) s;

\echo '== 4. VACUUM (VERBOSE) movies =='
\timing on
VACUUM (VERBOSE) movies;
\timing off

\echo '== 5. After VACUUM =='
SELECT round(scanned_percent::numeric, 2) AS not_all_visible_pct,
       dead_tuple_count, round(approx_free_percent::numeric, 2) AS free_pct
FROM pgstattuple_approx('movies');
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*) FROM (SELECT id FROM movies ORDER BY created_at DESC, id DESC OFFSET 300000 LIMIT 20000) s;
SELECT n_dead_tup, n_ins_since_vacuum, last_vacuum
FROM pg_stat_user_tables WHERE relname = 'movies';
