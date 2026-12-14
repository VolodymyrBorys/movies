-- C0 — backup + PITR recon (2026-12-14). Read-only: SELECTs, pg_settings, pg_stat_* and one
-- pg_sleep; nothing is changed. Run by the owner on the PRIMARY only:
--
--   psql -p 5432 -d nebula -X -f scripts/c0-backup-recon.sql 2>&1 | tee docs/perf/runs/c0-backup-recon.txt
--
-- Plus, outside psql (disk and tool versions; the data directory is printed below):
--   df -h "<data_directory>" ~ ; du -sh "<data_directory>" "<data_directory>/pg_wal"
--   pg_basebackup --version; pg_verifybackup --version; pg_combinebackup --version; pg_archivecleanup --version
--
-- Answers for the plan: is WAL archiving already on (C1 needs a restart only if not), how much
-- WAL the cluster writes (archive volume per day → disk for D1), cluster size (base backup size
-- and time), whether PG 17 WAL summarization is on (C4), slots / retention that interact with
-- archiving. Never prints archive_command / restore_command values if they could hold secrets:
-- only whether they are set.

\pset pager off
\pset null '(null)'

\echo '=== server'
SELECT version(),
       current_setting('port')        AS port,
       pg_is_in_recovery()            AS is_standby,
       current_setting('data_directory') AS data_directory,
       pg_postmaster_start_time()::timestamptz(0) AS started,
       now()::timestamptz(0)          AS now;

\echo '=== who am I (pg_basebackup needs REPLICATION or superuser; pg_ls_waldir needs pg_monitor)'
SELECT current_user,
       r.rolsuper       AS superuser,
       r.rolreplication AS replication,
       pg_has_role(current_user, 'pg_monitor', 'member') AS pg_monitor
  FROM pg_roles r
 WHERE r.rolname = current_user;

\echo '=== WAL / archiving / backup settings (pending_restart = changed in the file, not live yet)'
SELECT name,
       CASE WHEN name IN ('archive_command', 'restore_command', 'archive_library')
            THEN CASE WHEN setting = '' THEN '(empty)' ELSE '(set, value hidden)' END
            ELSE setting END AS setting,
       unit, context, source, pending_restart
  FROM pg_settings
 WHERE name IN ('wal_level', 'archive_mode', 'archive_command', 'archive_library', 'archive_timeout',
                'restore_command', 'summarize_wal', 'wal_summary_keep_time',
                'max_wal_size', 'min_wal_size', 'wal_keep_size', 'max_slot_wal_keep_size',
                'checkpoint_timeout', 'full_page_writes', 'wal_compression', 'wal_segment_size',
                'max_wal_senders', 'wal_sender_timeout', 'data_checksums', 'fsync', 'synchronous_commit')
 ORDER BY name;

\echo '=== archiver status (all zeros / nulls = archiving never ran)'
SELECT archived_count, last_archived_wal, last_archived_time::timestamptz(0),
       failed_count, last_failed_wal, last_failed_time::timestamptz(0),
       stats_reset::timestamptz(0)
  FROM pg_stat_archiver;

\echo '=== WAL files waiting for the archiver (.ready) — needs pg_monitor / superuser'
SELECT count(*) AS ready_files
  FROM pg_ls_archive_statusdir()
 WHERE name LIKE '%.ready';

\echo '=== pg_wal now'
SELECT count(*) AS segments, pg_size_pretty(sum(size)) AS total
  FROM pg_ls_waldir();

\echo '=== cluster size (a base backup copies all databases)'
SELECT datname, pg_size_pretty(pg_database_size(datname)) AS size
  FROM pg_database
 ORDER BY pg_database_size(datname) DESC;
SELECT pg_size_pretty(sum(pg_database_size(datname))) AS all_databases FROM pg_database;

\echo '=== tablespaces (pg_basebackup must map any non-default one)'
SELECT spcname, pg_tablespace_location(oid) AS location FROM pg_tablespace;

\echo '=== replication slots (they also hold WAL — see max_slot_wal_keep_size)'
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
  FROM pg_replication_slots;

\echo '=== WAL written since the stats reset (pg_stat_wal)'
SELECT pg_size_pretty(wal_bytes) AS wal_bytes, wal_records, wal_fpi,
       stats_reset::timestamptz(0),
       pg_size_pretty((wal_bytes / greatest(extract(epoch FROM now() - stats_reset), 1) * 86400)::bigint)
         AS avg_per_day_since_reset
  FROM pg_stat_wal;

\echo '=== WAL rate right now: LSN delta over 60 s (keep the app as it usually runs)'
SELECT pg_current_wal_lsn() AS lsn_start \gset
SELECT pg_sleep(60);
SELECT pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), :'lsn_start')) AS wal_in_60s,
       pg_size_pretty((pg_wal_lsn_diff(pg_current_wal_lsn(), :'lsn_start') * 1440)::bigint) AS extrapolated_per_day;

\echo '=== WAL summaries (PG 17, for incremental backups — empty unless summarize_wal = on)'
SELECT count(*) AS summaries FROM pg_available_wal_summaries();
