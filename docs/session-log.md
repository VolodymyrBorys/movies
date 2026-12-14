# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-14 (session 45) · Phase V: playback, watch progress, uploads

Branch `video-v1` (created by the owner from `board-live` at `79373bb`). Commits: `c942037` V1.1–V1.2, `a90278f` V1.3, `f775031` V1.6, `00aaf03` CLAUDE.md current state (V1), `2e193f3` V1.4, `62bd980` V2.1, `2e712d8` V2.1 checks, `a48b344` `docs/video.md`, plus the session 45 save commit. **Not pushed by the assistant** (no GitHub credentials in the sandbox) → owner pushes. Deleted at the owner's request (unreferenced): the three invalid `2026-12-13T1{3-42,4-12,4-42}*-search-contention.json` runs and the two `2026-12-14T12-0*-board-fanout-{redis,api}-restart.json` runs without a disruption. Owner's, untouched: `.env.example` (modified, unreadable in the sandbox).

### Completed
- V1 video playback on the host: sample video + MinIO bucket/reader (`scripts/media/`), `GET /v1/movies/:id/playback` (presigned, local signing), `VideoPlayer` with refresh on expiry, dev proxy `/movies-media`; V1.4 drill passed (owner).
- V1.6 server-side watch progress (`playback_progress`, `GET/PUT/DELETE /v1/movies/:id/progress`, "Continue from m:ss").
- V2.1 browser uploads (admin): `media_assets`, presigned multipart, `ListParts` check, `video.uploaded` in the same transaction, `media.transcode` declared, stale cleanup, writer identity, `VideoUploader` + `UploadRunner`.
- `docs/video.md` (Ukrainian walkthrough + drills), `docs/progress/media.md` (decisions, failure modes, verification).

### Decisions (owner unless noted; reasons in `docs/progress/media.md`)
- V1-a…d: same-origin proxy, viewer+, TTL 15 min + refresh, `mc` script (not OpenTofu).
- Watch progress on the server (option B), ordered by `session_id`/`seq`, no app rate limit.
- V2-a…e: admin uploads, parts from `ListParts`, outbox event now with a consumer-less queue, sample stays until V3, ≤ 2 GiB / 16 MiB parts.
- Assistant: expiry judged on the browser clock from `expiresInSeconds`; SDK checksum defaults `WHEN_REQUIRED` (else unsigned-by-browser headers → 403); reporter armed only after the resume seek; stale cleanup DB-only (MinIO `stale_uploads_expiry=24h`).

### Verification
- Assistant: `npx tsc -p .` and web `tsc` (app + spec) OK after each step; `eslint`/`prettier` on changed web files; vitest unit — media config 28, playback-url (SigV4 recomputed with `node:crypto`), progress validation, upload service 19, upload storage 9, topology 20; full `npx vitest run` fails only in 14 route/server files with `listen EPERM`; `bash -n` of the media scripts.
- Owner: `make-sample.sh` (63 MB, faststart OK), `setup-minio.sh` all PASS (reader + writer), migrations `1797276516843` and `1797277908352` on the app DB, route tests (`movie-playback`, `movie-progress`, `media-uploads`, `route-protection`), integration (`progress.int.test.ts`, `media-assets.int.test.ts`), `ng test`; live `curl` (206/200/403 tampered/403 expired/403 unsigned); V1.4 browser drill; V2.1 browser upload of the sample, `video.uploaded` queued in `media.transcode`.
- **Not verified:** V2.2 (1 GB, pause/resume, reload, offline, cancel); V1.4 p.5 (play vs pause after an automatic refresh) and p.11 (`n_tup_hot_upd` on the app DB) not reported; kind (V1.5); `mc stat` denial as the reader (cause unknown).

### Known issues / carried over
- `video-v1` and the 9 unpushed `board-live` commits under it: push + PR `board-live` → `master` first (owner).
- kind still on `board-rank.1` (no live-board producer, no media) and canary `p9.5`; API + canary possibly scaled to 0 for B7 run 2 — redeploy via `deploy.sh` with a new image (owner).
- `.env.example`: add the `MEDIA_*` names (owner; the sandbox cannot read it).
- `ffmpeg` (Homebrew) without libfreetype; `minio-mc` deprecated (disabled 2027-07-17).
- Angular CLI does not start in the sandbox (`~/.angular-config.json`); route tests need local ports → owner-run.
- `git switch` fails in the sandbox (`.env.example`) → branches in the owner's terminal.
- From session 44: native backups under `~/pg-backup/` to remove; `repmgr/` in the PG data dir; no `archive-push` log; B7 restart drills; `catchup_failed` path; 3 archiving alerts unseen live; backup schedule, C6 offsite, full-loss drill.
- From session 43 and older: dead code after the rank contract; `npm audit` (1 high) not analysed; Grafana list-cache panels miss `movies_board`; HOT/EXPLAIN after the backfill; canary log-header check; `k8s:validate`; Prometheus recreate for `ReviewJobsReconciled`/`EnvoyMetricsMissing`; UI review draft + P10.7 f/g in the browser; `*.tfplan` to delete; limits per process; reconciled messages without trace context; `/healthz`/`/readyz` public via Envoy.

### Next steps
1. Owner: push `video-v1` (and `board-live`), PR `board-live` → `master`.
2. Owner: V2.2 drill (`docs/video.md` §10, 1 GB file command there); report p.5/p.11 from V1.4 if known.
3. Assistant: V3 plan (transcoding consumer, HLS ladder, new `media_assets` states, `ffmpeg` in the worker image) for owner approval.
4. Owner: approve or edit the proposed CLAUDE.md "Current state" update for V2 (session 45 summary).
