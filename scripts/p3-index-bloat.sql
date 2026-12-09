-- P3.3a — physical state of the movies indexes: leaf density, fragmentation (pgstattuple).
--
--   psql -d nebula -X -f scripts/p3-index-bloat.sql > docs/perf/runs/p3-3a-index-bloat.txt
--
-- Writes ONE thing: `CREATE EXTENSION IF NOT EXISTS pgstattuple` (catalog only; owner approval
-- 2026-12-09; rollback: DROP EXTENSION pgstattuple). Everything else is read-only.
-- pgstatindex / pgstattuple read the whole relation (I/O ≈ its size: tens of MB here) and
-- take only an AccessShareLock — no blocking of reads or writes.
-- Needs superuser or the pg_stat_scan_tables role.
--
-- Hypothesis (postgres.md → Findings 1): the seed inserted rows ORDER BY created_at, so every
-- new key of movies_created_at_id_idx (created_at DESC, id DESC) is the SMALLEST in index
-- order → it goes to the leftmost leaf. Only a split of the RIGHTMOST page leaves it ~90% full
-- (fillfactor); any other leaf splits around the middle → ~50% density.

\set ON_ERROR_STOP on
\pset pager off

CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT extversion FROM pg_extension WHERE extname = 'pgstattuple';

\echo '== 1. Sizes =='
SELECT c.relname, c.relkind,
       pg_size_pretty(pg_relation_size(c.oid)) AS size,
       pg_relation_size(c.oid) / 8192          AS pages,
       c.reltuples::bigint                     AS reltuples
FROM pg_class c
WHERE c.relname IN ('movies', 'movies_pkey', 'movies_created_at_id_idx')
   OR c.oid IN (SELECT indexrelid FROM pg_index WHERE indrelid = 'movies'::regclass)
ORDER BY c.relkind DESC, c.relname;

\echo '== 2. Index definitions =='
SELECT indexrelid::regclass AS idx, pg_get_indexdef(indexrelid) AS definition
FROM pg_index WHERE indrelid = 'movies'::regclass ORDER BY 1;

\echo '== 3. B-tree internals (pgstatindex): density of leaf pages, fragmentation =='
SELECT i.indexrelid::regclass AS idx, s.*
FROM pg_index i
CROSS JOIN LATERAL pgstatindex(i.indexrelid::regclass) s
WHERE i.indrelid = 'movies'::regclass
ORDER BY 1;

\echo '== 4. Heap (pgstattuple_approx: visibility map + FSM, skips all-visible pages) =='
SELECT * FROM pgstattuple_approx('movies');

\echo '== 5. Statistics the planner uses for created_at / id (Finding 2) =='
SELECT attname, n_distinct, correlation, null_frac, avg_width,
       array_length(histogram_bounds::text::text[], 1) AS histogram_buckets
FROM pg_stats
WHERE schemaname = 'public' AND tablename = 'movies' AND attname IN ('created_at', 'id', 'status');
SELECT count(DISTINCT created_at) AS actual_distinct_created_at, count(*) AS rows FROM movies;
SHOW default_statistics_target;

\echo '== 6. Memory (Finding 3) =='
SELECT name, setting, unit, pg_size_pretty(setting::bigint * 8192) AS as_bytes
FROM pg_settings WHERE name IN ('shared_buffers', 'effective_cache_size');
SHOW work_mem;
