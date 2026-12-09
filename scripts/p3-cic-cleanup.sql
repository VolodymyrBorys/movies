-- P3.2 drill cleanup: delete the probe rows pgbench inserted into nebula.movies.
--
--   psql -d nebula -X -f scripts/p3-cic-cleanup.sql
--
-- Direct SQL bypasses the app's cache-invalidation outbox: the cached movie list may still
-- show probe rows until its TTL (60 s) expires. Probe rows never reached any API client.
\set ON_ERROR_STOP on
DELETE FROM movies WHERE title = 'p3-cic-probe';
