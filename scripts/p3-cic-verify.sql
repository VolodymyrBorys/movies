-- P3.2 drill verification after the expand migration (movies_created_at_id_asc_idx).
--
--   psql -d nebula -X -f scripts/p3-cic-verify.sql > docs/perf/runs/p3-3c-cic-verify.txt
--
-- Writes: `CREATE EXTENSION IF NOT EXISTS amcheck` (catalog only; needs owner approval;
-- rollback: DROP EXTENSION amcheck). bt_index_check(..., heapallindexed => true) proves that
-- EVERY heap row — including the ones pgbench inserted during the concurrent build — has its
-- entry in the new index. AccessShareLock only; reads the index and the heap (~400 MB).
-- Probe rows are NOT deleted here: scripts/p3-cic-cleanup.sql, after the contract step.

\set ON_ERROR_STOP on
\pset pager off

\echo '== 1. Index state (indisvalid = false would mean a failed build left it INVALID) =='
SELECT indexrelid::regclass AS idx, indisvalid, indisready, indislive,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size,
       pg_get_indexdef(indexrelid) AS definition
FROM pg_index WHERE indrelid = 'movies'::regclass ORDER BY 1;

\echo '== 2. Probe rows inserted by pgbench during the build =='
SELECT count(*) AS probe_rows, min(created_at) AS first, max(created_at) AS last
FROM movies WHERE title = 'p3-cic-probe';

\echo '== 3. amcheck: B-tree invariants + every heap tuple present in the index =='
CREATE EXTENSION IF NOT EXISTS amcheck;
SELECT bt_index_check('movies_created_at_id_asc_idx'::regclass, heapallindexed => true);
\echo 'bt_index_check passed (it raises an error otherwise)'

\echo '== 4. Density of both indexes =='
SELECT 'asc (new)' AS idx, * FROM pgstatindex('movies_created_at_id_asc_idx')
UNION ALL
SELECT 'desc (old)', * FROM pgstatindex('movies_created_at_id_idx');

\echo '== 5. Which index serves the keyset query now (both exist) =='
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM movies ORDER BY created_at DESC, id DESC LIMIT 21;
