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

## C3 — PITR drill (`scripts/c3-pitr-drill.sh`)

Scenario: database `pitr_drill` on the primary, table `important` (10 000 rows) → T = `now()` → 2 s → "accidental" `DROP TABLE important`; restore a copy of the cluster on :5440 with target T, pause at the end, archive off; check the table.

### (a) `pgbackrest restore --type=time` (owner run 2026-12-14, `docs/perf/runs/c3-pitr-pgbackrest-20261214T183147.txt`) — **PASS**

| | value |
| --- | --- |
| backup used | full `20261214-181656F` (taken 15 min before T) |
| files restored | 2 237 ms (977 MB on disk) |
| start → replay paused at T | 925 ms, 14 WAL segments fetched with `archive-get` |
| **RTO** (files + replay) | **3.2 s** |
| stop point | "recovery stopping before commit of transaction 56130, time 18:31:51.99" = the DROP; last replayed commit 18:31:47.8 (the CREATE) — T was 18:31:49.95 |
| result | `important` with 10 000 rows on :5440 after promote, absent on the primary |
| WAL archived after the DROP | 1.1 s after `pg_switch_wal()` (the archiver, not `archive_timeout`, set the RPO here) |

Findings:
1. **Reading the table touched by the stop transaction blocks while paused.** Replay stops at the first *commit* after the target, but the records before it are replayed — including the `AccessExclusiveLock` the `DROP` takes. While paused, the startup process holds that lock for a transaction that never commits, so `SELECT … FROM important` waited forever (run 1 hung at step 4 until the owner ran `pg_wal_replay_resume()`). Other tables read fine. Reading that table needs promote (the open transaction is rolled back). Script and guide fixed (`lock_timeout`, show the lock, promote, then read).
2. **RTO 3.2 s is for a fresh backup** (14 segments to replay). Replay time grows with the WAL since the backup — a restore from the June 2025 backup would have replayed ~1400 segments. The backup schedule, not the tool, decides RTO.
3. `WARN: unknown group 'admin' in backup manifest mapped to current group` — files in the data directory belong to macOS group `admin` (likely the `repmgr/` tree); harmless here.

### (b) native: `pg_basebackup -Fp` + `recovery.signal` + `restore_command = pgbackrest archive-get` (owner run 2026-12-14, `docs/perf/runs/c3-pitr-native-20261214T184017.txt`) — **PASS**

| | native | (a) pgBackRest |
| --- | --- | --- |
| base backup | plain, 2 972 ms, 1.0 GB stored, `pg_verifybackup` OK | full gzip, 12.1 s (C2), 194 MB stored |
| files restored | **1 341 ms** (`cp -R` of 1.0 GB) | 2 237 ms (decompress 194 MB → 977 MB) |
| start → paused at T | 851 ms, 3 segments (backup taken seconds before T) | 925 ms, 14 segments |
| **RTO** | **2.2 s** | 3.2 s |
| read of `important` while paused | `canceling statement due to lock timeout`; `AccessExclusiveLock held by startup` | (hung — run before the fix) |
| promote (`pg_wal_replay_resume()` → not in recovery) | 296 ms | — |
| result | 10 000 rows after promote | 10 000 rows |

Findings:
1. **The trade-off is storage vs restore speed, not correctness:** the uncompressed plain backup restores ~0.9 s faster (a copy, no decompression) but stores ×5 more (1.0 GB vs 194 MB) and has no retention. Plain + no compression was also 4× faster to take than the tar.gz in C2 (3.0 s vs 13.7 s): gzip at one core dominates, not I/O.
2. Both paths fetch WAL the same way (`archive-get`): what `pgbackrest restore` adds is choosing the backup set for the target, writing `restore_command` / `recovery.signal` / target settings, `--archive-mode=off`, and decompression — the recovery itself is PostgreSQL's in both.
3. **Lock finding confirmed** with the fixed script: the lock of the uncommitted stop transaction is held by the `startup` process; reads of other tables are unaffected; promote releases it.
4. Replay was < 1 s in both runs because the backups were minutes old; RTO for this cluster is dominated by copying ~1 GB until the WAL since the backup grows — C4 (incremental) and a backup schedule bound that.

## C5 — archiving alerts (`observability/prometheus/rules/postgres-archiving.rules.yml`, runbooks in `docs/progress/observability.md`)

Rules: `PgWalArchivingFailing` (failures and no success in 5 min, for 2m, critical), `PgWalArchiveStale` (archive > 10 min old while the WAL position moved 2–7 min ago and no failures — a hung archiver; blind without a connected standby), `PgWalDirectoryLarge` (> 2 GiB for 10m), `PgArchiverMetricsMissing`. Only series postgres_exporter v0.17.1 already exposes (`pg_stat_archiver_*`, `pg_wal_size_bytes`, `pg_stat_replication_pg_current_wal_lsn_bytes`) — no custom exporter queries. 13 promtool cases, mutation-checked.

### Drill — broken `archive_command` (owner run 2026-12-14, `scripts/c5-archive-break-drill.sh`, `docs/perf/runs/c5-archive-drill-20261214T190118.txt`)

`ALTER SYSTEM SET archive_command = 'false'` + reload for 10 min, a little WAL + a segment switch every 30 s; restored with `ALTER SYSTEM RESET` (trap).

| time | event |
| --- | --- |
| 19:01:19 | broken; `failed` +3 per 30 s (3 tries per cycle), `.ready` +1 per switch, `archived` frozen at 349 — the PITR window stops here |
| 19:05:52 (+4.5 min) | `PgWalArchivingFailing` **pending** — the last success left the 5-min window |
| 19:07:54 (+6.6 min) | **firing** (`for: 2m`) |
| 19:11:19 | restored |
| 19:11:42 (+23 s) | 20 waiting segments archived (349 → 369), `.ready` 0, no alert active |

Findings:
1. **Detection takes ~6.6 min** from the break: 5 min for the last success to leave the window + `for: 2m`, minus scrape/eval alignment. The price of not paging on one transient failure; a shorter window would trade it for noise.
2. **The backlog drained in ~23 s** in order — no gap in the archive (a restore can cross the outage once it is pushed). While broken, `pg_wal` grew only 256 → 336 MB: little WAL was written and old segments are recycled.
3. **Defect found and fixed:** `PgWalArchiveStale` went pending next to `PgWalArchivingFailing` (its condition did not exclude failures) — it would have fired as a duplicate after 5 more minutes. Now `unless` failures in 10 min; regression case in the tests.

## C4 — PG 17 incremental vs pgBackRest incr (owner run 2026-12-14, `scripts/c4-incremental-drill.sh`, `docs/perf/runs/c4-incremental-20261214T195500.txt`) — **PASS**

`summarize_wal` turned on (ALTER SYSTEM + reload, stays on). Table `pitr_drill.c4_data` 2 M rows (189 MB); full backups; then UPDATE of ids 1–50 000 (contiguous pages) + INSERT of 50 000 rows (≈ 5 % of the table, nothing else in the 1.2 GB cluster); incremental backups; combine; start the combined copy.

| | native PG 17 (`pg_basebackup --incremental`, block-level via WAL summaries) | pgBackRest `--type=incr` (default: file-level) |
| --- | --- | --- |
| full | plain 3.2 s, 1.2 GB | (existing full `20261214-181656F`; baseline incr with the new table: 7.1 s, 200 MB → 61 MB) |
| **incremental after the change** | **0.8 s, 58 MB** (uncompressed, incl. the WAL streamed with `-X stream`) | **6.8 s, 198 MB copied → 62.5 MB stored** (gzip) |
| what it copies | only the changed 8 kB blocks of changed relations | every relation **file** that changed — whole (the 189 MB heap of `c4_data` for 5 % changed rows) |
| restore prep | `pg_combinebackup full incr1` 2.3 s → 1.2 GB, `pg_verifybackup` OK; started in 0.5 s, 100 000 changed rows + 2 050 000 total present | `pgbackrest restore` resolves the chain itself |

Findings:
1. **Block-level wins on a small change in a big file:** 0.8 s vs 6.8 s to take; 58 MB raw vs 198 MB read and compressed. Stored size ends up similar (58 MB uncompressed vs 62.5 MB gzip) only because pgBackRest compresses — on a 1 GB relation segment with a few changed pages the gap would be ×100s.
2. **What the native one leaves to you:** chain bookkeeping (`--incremental` needs the previous backup's `backup_manifest`, combining needs every backup in the chain, in order), no compression, no retention, no repo; WAL summaries must cover the whole range since the parent backup (`summarize_wal` on before the parent was taken; summaries kept `wal_summary_keep_time` = 10 days — an incremental against an older parent fails).
3. Not measured: how the 58 MB split between changed blocks and streamed WAL (`du -sh incr1/base incr1/pg_wal` — owner); pgBackRest **block incremental** (`repo1-block=y` + `repo1-bundle=y`, pgBackRest ≥ 2.46) would make pgBackRest block-level too — candidate, not run.

## Retention check (owner run 2026-12-14, `docs/perf/runs/c-retention-20261214T195858.txt`)

A third full (`pgb --type=full backup`) with `repo1-retention-full=2`; `expire` runs after every backup.

| | before | after |
| --- | --- | --- |
| backups | full 2025-06-25 (+ incr), full `20261214-181656F` (+ 2 incr from C4) | full `20261214-181656F` (+ 2 incr), full **`20261214-195859F`** |
| WAL archive range | `…00/08` → `…05/D2` | **`…05/62`** → `…05/D4` (start of the oldest kept full) |
| archive on disk | 1.2 GB, 1496 files | **124 MB, 123 files** |
| backups on disk | 358 MB | 616 MB (new full 257.8 MB: 1.2 GB with `c4_data`, 19.5 s) |
| expire | — | 0.48 s: "expire full backup set 20250625-222557F, …223138I", "remove archive … stop = …05/61" |

Findings:
1. Retention works as configured once there are more fulls than `retention-full`: the June 2025 set and 18 months of WAL went in < 0.5 s. **The PITR window now starts at 2026-12-14 18:16** — nothing earlier is restorable (accepted by the owner before the run).
2. The window is "2 fulls back", so its length depends on how often a full is taken — still no schedule (open item). Incr/diff backups of the oldest full are expired with it.
3. `--type=full` took 19.5 s for 1.2 GB (12.1 s for 976 MB in C2): roughly linear in the cluster size, one gzip process.

## Closure (2026-12-14, owner: "close phase C")

Proved: a restore to the moment before an accidental `DROP` works by both paths (pgBackRest 3.2 s, native 2.2 s, for 1.2 GB with a fresh backup); RPO bounded by `archive_timeout` (60 s) and the archive keeps up (pushed 1.1 s after a switch, a 20-segment backlog drained in 23 s); broken archiving is detected (`PgWalArchivingFailing`, ~6.6 min); retention removes old backups and WAL; PG 17 incrementals are block-level. Production mapping: `docs/progress/cloud.md` §14. Open items: `docs/learning/phases.md` → Phase C "Open at closure" — first of all **a backup schedule** (without it the RTO numbers above do not hold: replay grows with the age of the newest backup).

