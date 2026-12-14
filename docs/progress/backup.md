# Backup + PITR — progress

_Started: 2026-12-14 · Phase C (owner request 2026-12-14; plan: `docs/learning/current-phase.md` → "C: Backup + PITR"). Config and command output are the source of truth._

## Why

A replica is not a backup: it replays every change within milliseconds, including a `DROP TABLE` or a `DELETE` without `WHERE`. Point-in-time recovery (PITR) = a **base backup** (a consistent copy of the data directory, taken online) + **archived WAL** from that backup on, replayed up to a chosen moment. Questions to answer with evidence:

- **RPO** — how much committed data can be lost: the WAL not yet archived when the primary is lost. Bounded by `archive_timeout` on a quiet system (a partly filled segment is archived at the latest after it).
- **RTO** — how long a restore of this cluster takes (copy base backup + replay WAL).
- **Does a backup restore?** Only a restore drill proves it.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| A | pgBackRest (already set up by the owner before C) stays the system of record; the restore mechanism is studied natively and compared with `pgbackrest restore` (owner, 2026-12-14) | PG allows one `archive_command`; replacing it would orphan the existing backups; the restore side is where PITR is decided |
| D1 | Archive = pgBackRest repo `~/software/postgresql/pgbackrest`; native base backups in `~/pg-backup/` | outside the git repo; LAB: same disk as the data — losing the disk loses both (C6: offsite repo) |
| D2 | `archive_mode = on` (already), not `always` | standbys don't archive; after a failover the new primary must be configured to |
| D4 | Restores go to a throwaway cluster on :5440 | a drill never touches the primary or the app |

## C0 — recon (owner run 2026-12-14, `scripts/c0-backup-recon.sql` → `docs/perf/runs/c0-backup-recon.txt`)

| | value |
| --- | --- |
| server | PostgreSQL 17.12 (Homebrew), data directory `/opt/homebrew/var/postgresql@17` (1.3 GB on disk, `pg_wal` 288 MB) |
| cluster | 962 MB over all databases (`nebula` 924 MB); default tablespaces only |
| WAL / archiving | `wal_level=replica`, `archive_mode=on`, `archive_timeout=60s`, `archive_command = pgbackrest --stanza=demo … archive-push %p` |
| archiver | 249 segments archived since 2026-12-13 15:15, 0 failed, 0 `.ready` waiting |
| WAL written | 1.46 GB since 2026-12-13 15:15 (≈ 1.5 GB/day, includes the 1M-row rank backfill); 0 bytes in 60 s with the app idle |
| slots | `nebula_replica1/2` physical, active, 0 bytes retained; `max_slot_wal_keep_size = -1` (known, P3.6a) |
| incremental prerequisites | `summarize_wal = off`, 0 WAL summaries |
| tools | `pg_basebackup`, `pg_verifybackup`, `pg_combinebackup`, `pg_archivecleanup` 17.12 |

Findings:

1. **Archiving was already on (pgBackRest)** — C1 becomes an audit, not a setup; no primary restart needed.
2. **`archive_timeout` inflates the archive:** 249 segments × 16 MB ≈ 4 GB archived for 1.46 GB of WAL. On low traffic the server switches to a new segment every 60 s and the archived file is a full 16 MB however little it holds. The price of bounding RPO by a minute; compression (pgBackRest compresses by default) should shrink the padding to almost nothing — to measure in C1 (`du` of the repo archive vs 249 × 16 MB).
3. **`data_checksums = off`:** `pg_verifybackup` / pgBackRest verify files against the backup manifest, not page contents — a page corrupted before the backup is copied as is and nothing detects it. Turning checksums on needs `pg_checksums --enable` on a stopped cluster (and on each replica). Recorded as a limitation, not a C task.

## C1 — audit of the existing archiving (owner run 2026-12-14, `docs/perf/runs/c1-pgbackrest-audit.txt`, `c1-pgbackrest-verify.txt`)

| | value |
| --- | --- |
| pgBackRest | 2.60.1, stanza `demo` ok, `cipher: none` |
| backups before C2 | one full `20250625-222557F` (DB 36.4 MB then) + one incr the same day — **18 months old** |
| WAL archive | `…0001` → `…05/5F` (1381 segments): 1381 × 16 MiB ≈ 21.6 GiB raw → **1.0 GB** in the repo (gzip, ≈ ×21: the `archive_timeout` padding compresses to almost nothing) |
| `pgb verify` | completed successfully in 16.9 s (backups + WAL continuity) |
| archive-push log | no `demo-archive-push.log` in `log/` (only backup/expire/stanza-create) — cause unknown; errors of the archiver would then only be in the PostgreSQL server log and `pg_stat_archiver` |

Findings:
1. **No usable recent backup:** a PITR would have started from a 36 MB backup and replayed 1381 segments (18 months of changes). `verify` says the chain is continuous, so it was possible — but slow, and never tried.
2. **Retention never ran:** `retention-full=2` with a single full → `expire` keeps everything; the archive grew since June 2025.

## C2 — base backups (owner run 2026-12-14, `docs/perf/runs/c2-pgbackrest-full.txt`, `c2-pg-basebackup.txt`)

| | pgBackRest `--type=full` | `pg_basebackup -Ft -z -X stream --checkpoint=fast` |
| --- | --- | --- |
| wall time | **12.1 s** (10.3 s user) | **13.7 s** (9.7 s user) |
| data | 976 MB, 2251 files | 1 000 620 kB |
| stored | **193.9 MB** (×5 gzip) | not recorded (`du ~/pg-backup` — owner) |
| verify | `pgb verify` ok (C1) | `pg_verifybackup`: 2252 × "present in the manifest but not on disk" — **not corruption**: PG 17 verifies plain-format backups only (tar support arrived in PG 18); the tar contents were never looked at |
| after | `expire` removed WAL `…01`–`…07` (before the oldest backup) | — |

Findings:
1. The new full backup `20261214-181656F` makes PITR from today practical. With two fulls now, the next full lets `expire` drop the June 2025 set and its WAL (the 1 GB archive shrinks).
2. Native backups for C3/C4 should be **plain** (`-Fp`): verifiable by `pg_verifybackup` in PG 17 and startable without unpacking.
3. **`repmgr/` inside the data directory** (225 files: sources, `.o`, docs) — copied into every backup. Not PostgreSQL's; moving it out is the owner's call.

How-to (make a backup, restore to a time, return lost rows, full-loss procedure): `docs/backup-restore.md` (restore steps not yet run — C3 validates them).
