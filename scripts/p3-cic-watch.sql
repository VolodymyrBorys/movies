-- P3.2 drill monitor: every 1 s — phase of CREATE INDEX CONCURRENTLY, who holds which lock
-- on movies, how many sessions wait on a lock. Read-only. Stop with Ctrl+C.
-- Interval is an integer on purpose: psql parses "0.5" with the locale (uk_UA decimal comma)
-- and rejects it.
--
--   psql -d nebula -X -f scripts/p3-cic-watch.sql | tee docs/perf/runs/p3-3c-cic-watch.txt

\pset pager off
SELECT clock_timestamp()::time(1) AS t,
       (SELECT phase || ' ' || coalesce(blocks_done || '/' || blocks_total, '')
          FROM pg_stat_progress_create_index LIMIT 1)                       AS cic_phase,
       (SELECT string_agg(DISTINCT coalesce(nullif(a.application_name, ''), 'psql') || ':' || l.mode
                          || CASE WHEN l.granted THEN '' ELSE ' (WAITING)' END, ', ')
          FROM pg_locks l JOIN pg_stat_activity a USING (pid)
         WHERE l.relation = 'movies'::regclass AND a.pid <> pg_backend_pid()) AS movies_locks,
       (SELECT count(*) FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND datname = current_database())    AS lock_waiters
\watch 1
