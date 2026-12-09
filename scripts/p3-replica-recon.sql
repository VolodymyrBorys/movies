-- P3.6a — replication recon. Read-only: SELECTs and SHOW-like reads only, nothing is changed.
-- One file for every server: it detects primary vs standby with pg_is_in_recovery().
-- Never prints primary_conninfo / pg_stat_wal_receiver.conninfo (may contain a password).
-- Run by the owner on the primary and on each replica (adjust host/port), e.g.:
--
--   { for p in 5432 <replica1-port> <replica2-port>; do
--       echo "################ port $p"; psql -p "$p" -d nebula -X -f scripts/p3-replica-recon.sql
--     done; } 2>&1 | tee docs/perf/runs/p3-6a-recon.txt
--
-- Some columns of pg_stat_replication / pg_stat_wal_receiver are NULL unless the user is a
-- superuser or member of pg_monitor — the "who am I" section shows which applies.

\pset pager off
\pset null '(null)'

\echo '=== server'
SELECT version(),
       current_setting('port')        AS port,
       current_database()             AS db,
       pg_is_in_recovery()            AS is_standby,
       now()::timestamptz(0)          AS now;

SELECT pg_is_in_recovery() AS is_standby \gset

\echo '=== who am I (privileges needed for the drill)'
SELECT current_user,
       r.rolsuper                                                          AS superuser,
       pg_has_role(current_user, 'pg_monitor', 'member')                   AS pg_monitor,
       has_function_privilege('pg_wal_replay_pause()', 'execute')          AS can_pause_replay,
       has_function_privilege('pg_wal_replay_resume()', 'execute')         AS can_resume_replay
  FROM pg_roles r
 WHERE r.rolname = current_user;

\echo '=== replication settings'
SELECT name, setting, unit, source
  FROM pg_settings
 WHERE name IN ('wal_level', 'max_wal_senders', 'max_replication_slots', 'wal_keep_size',
                'max_slot_wal_keep_size', 'synchronous_standby_names', 'synchronous_commit',
                'hot_standby', 'hot_standby_feedback', 'max_standby_streaming_delay',
                'recovery_min_apply_delay', 'primary_slot_name', 'wal_receiver_status_interval',
                'track_commit_timestamp')
 ORDER BY name;

\echo '=== databases on this server (physical replication copies all of them)'
SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname;

\echo '=== app data visible here (same on all servers => the replica serves nebula)'
SELECT to_regclass('public.movies') IS NOT NULL AS movies_table_exists;
SELECT count(*)                          AS movies_rows,
       max(created_at)::timestamptz(0)   AS newest_created_at,
       max(version)                      AS max_version
  FROM movies
 WHERE to_regclass('public.movies') IS NOT NULL;

\echo '=== logical replication (a logical subscriber is NOT in recovery and is writable)'
SELECT pubname, puballtables FROM pg_publication;
SELECT subname, subenabled FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database());

\if :is_standby
  \echo '=== STANDBY: receive / replay position and lag'
  SELECT pg_last_wal_receive_lsn()                                  AS receive_lsn,
         pg_last_wal_replay_lsn()                                   AS replay_lsn,
         pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS received_not_replayed_bytes,
         pg_last_xact_replay_timestamp()::timestamptz(3)            AS last_replayed_xact_at,
         (now() - pg_last_xact_replay_timestamp())::interval(3)     AS since_last_replayed_xact,
         pg_get_wal_replay_pause_state()                            AS replay_pause_state;

  \echo '=== STANDBY: WAL receiver (conninfo omitted)'
  SELECT status, sender_host, sender_port, slot_name,
         written_lsn, flushed_lsn, latest_end_lsn,
         last_msg_receipt_time::timestamptz(3) AS last_msg_receipt_time,
         latest_end_time::timestamptz(3)       AS latest_end_time
    FROM pg_stat_wal_receiver;
\else
  \echo '=== PRIMARY: current WAL position'
  SELECT pg_current_wal_lsn() AS current_lsn;

  \echo '=== PRIMARY: connected standbys (pg_stat_replication)'
  SELECT pid, application_name, client_addr, state, sync_state, sync_priority,
         sent_lsn, write_lsn, flush_lsn, replay_lsn,
         pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes,
         write_lag, flush_lag, replay_lag,
         reply_time::timestamptz(3) AS reply_time
    FROM pg_stat_replication
   ORDER BY application_name;

  \echo '=== PRIMARY: replication slots (an inactive or paused consumer makes the primary keep WAL)'
  SELECT slot_name, slot_type, database, active, wal_status, restart_lsn,
         pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS wal_retained,
         pg_size_pretty(safe_wal_size)                                      AS safe_wal_size
    FROM pg_replication_slots
   ORDER BY slot_name;
\endif
