# Current phase: V — Video playback (planned 2026-12-14; V1 + V1.6 + V2.1 done on the host 2026-12-14)

_Read at session start. Previous work: phase C Backup + PITR closed with open items 2026-12-14 (`phases.md` → Phase C, `docs/progress/backup.md`); the "selected open items" round incl. board rank, live board B1–B7 and the 2026-12-13 side tasks moved to `phases.md` → "Selected open items round" (open there: kind deploy of `board-live`, B7 disruption drills). Owner order (2026-12-12): all live drills at the very end._

**Next task:** V2.2 drill (owner, checklist `docs/video.md` §10) → assistant writes the V3 plan (transcoding) for approval. V1.5 kind deferred with the live drills. In parallel (owner): push `video-v1`; PR `board-live` → `master` first (`video-v1` is branched from it). Owner backlog: `docs/session-log.md` → Known issues.

Technical details, decisions with reasons, verification log: `docs/progress/media.md`. Walkthrough (Ukrainian): `docs/video.md`.

## V: Video playback (owner request 2026-12-14: "like Spotify loads songs, we load videos"; plan approved)

Goal: production-shaped video delivery — bytes never go through the Node API (it only signs short-lived URLs); object storage, HTTP Range/206, an HLS transcoding pipeline on the existing queue/outbox machinery, adaptive bitrate, player QoE metrics. Out of scope: real CDN, DRM, live streaming.

Decisions (owner, 2026-12-14): **D1** synthetic `ffmpeg` video. **D2** MinIO from P11, own bucket `movies-media` + own users. **D3** `@aws-sdk/client-s3` + `s3-request-presigner` (installed `^3.1189.0`), `hls.js` (V4), `ffmpeg` (host; worker image in V3 — size and trivy findings to watch). **D4** `media_assets` + outbox events. **D5** scope V1–V4, V5 optional. **V1-a** same origin via proxy/edge; **V1-b** playback viewer+; **V1-c** TTL 15 min + refresh on expiry; **V1-d** `mc` script, not OpenTofu. **V1.6** watch progress on the server. **V2-a** uploads admin only; **V2-b** complete from `ListParts`; **V2-c** `video.uploaded` via outbox now, `media.transcode` without consumer; **V2-d** playback keeps the sample until V3; **V2-e** ≤ 2 GiB, 16 MiB parts. Reasons: `docs/progress/media.md` → Decisions.

| Stage | What | Proof |
| --- | --- | --- |
| V1 | storage + direct playback: one shared video for all movies, `GET /v1/movies/:id/playback` → presigned URL, `<video>` plays from MinIO | 206 + seeking; API serves only JSON; expired → 403 |
| V2 | browser upload via presigned multipart → outbox `video.uploaded` | 1 GB upload bypasses the API; resume after a break |
| V3 | worker `ffmpeg` → HLS 240/480/720p, deterministic keys, state in PG, retries, reconciliation, metrics | kill the worker mid-job → `ready`, no duplicates |
| V4 | `hls.js` ABR + QoE beacons (startup, rebuffer, switches) | throttled network → down-switch; QoE in Grafana |
| V5 (opt.) | segment cache in front of MinIO + signed access for the whole HLS stream | repeat view never hits MinIO; unsigned → 403 |

## Checklist

- [x] V1.0 recon — host had no `ffmpeg`/`mc`; owner installed `ffmpeg` 9.1 (no libfreetype) and `minio-mc` (tap `minio/stable` → 410; `minio-mc` deprecated, disabled 2027-07-17).
- [x] V1.1 `scripts/media/make-sample.sh` + `setup-minio.sh` (bucket, reader, sample upload, least-privilege checks) — owner runs all PASS.
- [x] V1.2 `GET /v1/movies/:id/playback` + `src/config/media.ts` — unit + route tests, live `curl` checks (owner).
- [x] V1.3 UI `VideoPlayer`, refresh on expiry, dev proxy `/movies-media` — `ng test` + browser (owner).
- [x] V1.6 watch progress (`playback_progress`, `GET/PUT/DELETE /v1/movies/:id/progress`, `ProgressReporter`) — migration, route/int/`ng test` (owner).
- [x] V1.4 drill (owner: "all passed"; p.5 play-vs-pause after refresh and p.11 `n_tup_hot_upd` not reported).
- [ ] V1.5 kind (deferred with the live drills): Envoy rule `/movies-media` → MinIO (ExternalName, no request timeout, part PUT body size), Secret `MEDIA_*`, NetworkPolicy egress api → 9000, new image tag.
- [x] V2.1 uploads (`media_assets`, admin routes, writer identity, `media.transcode` declared, stale cleanup, `VideoUploader` + `UploadRunner`) — route/int/`ng test`, `setup-minio.sh` writer checks, browser upload of the 63 MB sample, `video.uploaded` queued (owner).
- [ ] V2.2 drill (owner): ~1 GB upload — only JSON through the API, pause/resume, reload + same file → resume, other file → 409, offline mid-part, cancel → `aborted` without object, outbox count = queue count, metrics (`docs/video.md` §10).
- [ ] V3 plan (assistant → owner approval): consumer of `media.transcode`, `ffmpeg` → HLS 240/480/720p, new `media_assets` states (expand-only), deterministic output keys, retries/reconciliation, metrics, `ffmpeg` in the worker image; playback switches from the sample to the movie's own asset.
- [ ] V4 `hls.js` ABR + QoE beacons.
