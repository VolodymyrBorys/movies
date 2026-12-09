-- P3.3b — index key order vs insert order: (created_at DESC, id DESC) vs (created_at, id)
-- for rows inserted in time order (newest last), as the seed and production do.
--
--   psql -d movies_test -X -f scripts/p3-index-order.sql > docs/perf/runs/p3-3b-index-order.txt
--
-- TEST DB ONLY (guard). Commits one thing: `CREATE EXTENSION IF NOT EXISTS pgstattuple` in
-- movies_test (owner approval 2026-12-09). The probe tables live in ONE transaction that ends
-- with ROLLBACK (~2 × 1M rows: takes tens of seconds, writes WAL; nothing stays).
--
-- Indexes are created BEFORE the inserts: a CREATE INDEX on existing rows builds packed pages
-- (fillfactor 90) whatever the key order — only organic inserts show the split behaviour.
--
-- Steps: (1) 1M rows into each table, oldest first; (2) pgstatindex both; (3) keyset queries
-- on both (the ASC index is read backwards); (4) REINDEX the DESC index; (5) 100k newer rows
-- into both → does the rebuilt DESC index stay dense?
-- Caveat: everything is cached right after the inserts — buffers show pages touched, not disk
-- reads; the fragmentation effect (backward file order) needs a cold cache and is not measured.

\set ON_ERROR_STOP on
\pset pager off

DO $$
BEGIN
  IF current_database() NOT LIKE '%\_test' THEN
    RAISE EXCEPTION 'refusing to run on % (database name must end with _test)', current_database();
  END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS pgstattuple;

BEGIN;

-- Width close to movies (~340 B per row) so heap fetches cost about the same.
CREATE TABLE p3_probe_desc (id uuid NOT NULL, created_at timestamptz NOT NULL, filler text NOT NULL);
CREATE TABLE p3_probe_asc  (id uuid NOT NULL, created_at timestamptz NOT NULL, filler text NOT NULL);
CREATE INDEX p3_probe_desc_idx ON p3_probe_desc (created_at DESC, id DESC);
CREATE INDEX p3_probe_asc_idx  ON p3_probe_asc  (created_at, id);

-- 1M rows over ~3 years, one every 94 s, inserted oldest first (ORDER BY created_at).
INSERT INTO p3_probe_desc
SELECT gen_random_uuid(), timestamptz '2023-12-01' + g * interval '94 seconds', repeat('x', 300)
FROM generate_series(1, 1000000) g ORDER BY g;
INSERT INTO p3_probe_asc SELECT * FROM p3_probe_desc ORDER BY created_at;
ANALYZE p3_probe_desc;
ANALYZE p3_probe_asc;

\echo '== 2. After 1M organic inserts =='
SELECT 'desc' AS idx, * FROM pgstatindex('p3_probe_desc_idx')
UNION ALL
SELECT 'asc', * FROM pgstatindex('p3_probe_asc_idx');

-- Cursor of a "deep" keyset page: the row in the middle of the time range.
SELECT created_at AS mid_created_at, id AS mid_id
FROM p3_probe_asc ORDER BY created_at, id OFFSET 500000 LIMIT 1 \gset

\echo '== 3a. First keyset page (LIMIT 21) — DESC index =='
EXPLAIN (ANALYZE, BUFFERS) SELECT id, created_at FROM p3_probe_desc
ORDER BY created_at DESC, id DESC LIMIT 21;
\echo '== 3a. First keyset page (LIMIT 21) — ASC index (expect Index Scan Backward) =='
EXPLAIN (ANALYZE, BUFFERS) SELECT id, created_at FROM p3_probe_asc
ORDER BY created_at DESC, id DESC LIMIT 21;

\echo '== 3b. Deep keyset page — DESC index =='
EXPLAIN (ANALYZE, BUFFERS) SELECT id, created_at FROM p3_probe_desc
WHERE (created_at, id) < (:'mid_created_at'::timestamptz, :'mid_id'::uuid)
ORDER BY created_at DESC, id DESC LIMIT 21;
\echo '== 3b. Deep keyset page — ASC index =='
EXPLAIN (ANALYZE, BUFFERS) SELECT id, created_at FROM p3_probe_asc
WHERE (created_at, id) < (:'mid_created_at'::timestamptz, :'mid_id'::uuid)
ORDER BY created_at DESC, id DESC LIMIT 21;

\echo '== 3c. Range of 10k rows (leaf pages dominate) — DESC index =='
EXPLAIN (ANALYZE, BUFFERS) SELECT id, created_at FROM p3_probe_desc
ORDER BY created_at DESC, id DESC LIMIT 10000;
\echo '== 3c. Range of 10k rows — ASC index =='
EXPLAIN (ANALYZE, BUFFERS) SELECT id, created_at FROM p3_probe_asc
ORDER BY created_at DESC, id DESC LIMIT 10000;

\echo '== 4. REINDEX of the DESC index (plain, inside the transaction) =='
REINDEX INDEX p3_probe_desc_idx;
SELECT 'desc_reindexed' AS idx, * FROM pgstatindex('p3_probe_desc_idx');

\echo '== 5. +100k newer rows into both: does the rebuilt DESC index stay dense? =='
INSERT INTO p3_probe_desc
SELECT gen_random_uuid(), timestamptz '2023-12-01' + (1000000 + g) * interval '94 seconds', repeat('x', 300)
FROM generate_series(1, 100000) g ORDER BY g;
INSERT INTO p3_probe_asc
SELECT * FROM p3_probe_desc WHERE created_at > timestamptz '2023-12-01' + 1000000 * interval '94 seconds'
ORDER BY created_at;
SELECT 'desc_reindexed+100k' AS idx, * FROM pgstatindex('p3_probe_desc_idx')
UNION ALL
SELECT 'asc+100k', * FROM pgstatindex('p3_probe_asc_idx');

ROLLBACK;
