# Current phase: V — Video playback (planned 2026-12-14; D1–D5 approved, V1 decisions pending)

_Read at session start. Previous work: phase C Backup + PITR closed with open items 2026-12-14 (`phases.md` → Phase C, `docs/progress/backup.md`); the "selected open items" round incl. board rank, live board B1–B7 and the 2026-12-13 side tasks moved to `phases.md` → "Selected open items round" (open there: kind deploy of `board-live`, B7 disruption drills). Owner order (2026-12-12): all live drills at the very end._

**Next task:** V1.0 recon (owner runs the 3 commands below) + owner decides V1-a…d → assistant records them here and starts V1.1. In parallel (owner): PR `board-live` → `master`; kind on a new image (`docs/practices.md` §2.1: API + canary, before relying on the live board). Owner backlog: `docs/session-log.md` → Known issues.

## V: Video playback (owner request 2026-12-14: "like Spotify loads songs, we load videos"; plan approved)

Goal: production-shaped video delivery — bytes never go through the Node API (it only signs short-lived URLs); object storage, HTTP Range/206, later an HLS transcoding pipeline on the existing queue/outbox machinery, adaptive bitrate, player QoE metrics. Out of scope: real CDN, DRM, live streaming.

Decisions (owner, 2026-12-14): **D1** synthetic video from `ffmpeg testsrc2` (timer in frame → seeking is checkable; no licence), optionally Big Buck Bunny (CC-BY). **D2** MinIO from P11 (`infra/local/compose.yml`, 127.0.0.1:9000), own bucket `movies-media` + own least-privilege user; the OpenTofu state bucket untouched. **D3** dependencies: `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (API), `hls.js` (UI), `ffmpeg` (host + worker image; image size and trivy findings to watch). **D4** table `media_assets` + outbox events (expand-only migration; from V2/V3). **D5** scope V1–V4, V5 optional.

| Stage | What | Proof |
| --- | --- | --- |
| V1 | storage + direct playback: one shared video for all movies, `GET /v1/movies/:id/playback` → presigned URL, `<video>` plays from MinIO | 206 + seeking; API serves only JSON; expired → 403 |
| V2 | browser upload via presigned multipart → outbox `video.uploaded` | 1 GB upload bypasses the API; resume after a break |
| V3 | worker `ffmpeg` → HLS 240/480/720p, deterministic keys, state in PG, retries, reconciliation, metrics | kill the worker mid-job → `ready`, no duplicates |
| V4 | `hls.js` ABR + QoE beacons (startup, rebuffer, switches) | throttled network → down-switch; QoE in Grafana |
| V5 (opt.) | segment cache in front of MinIO + signed access for the whole HLS stream | repeat view never hits MinIO; unsigned → 403 |

### V1 plan (proposed 2026-12-14; decisions V1-a…d pending)

Flow: UI → `GET /v1/movies/:id/playback` (viewer+) → API computes a SigV4 presigned GET locally (no network) for `MEDIA_PUBLIC_ENDPOINT` → `{url, expiresAt}` → `<video src>` → Range requests to the same origin → dev proxy :4200 / Envoy :8443 → MinIO :9000 (206). SigV4 signs `Host`: the URL is presigned for the public origin and the proxy keeps `Host` (`changeOrigin: false`) so MinIO validates against the same host.

Pending decisions (assistant recommends the first option each): **V1-a** same origin via proxy/edge (no CORS, CSP `media-src 'self'`, no mixed content in kind) vs CORS + direct MinIO; **V1-b** playback for viewer+ vs public; **V1-c** TTL 15 min + the player refreshes an expired URL and resumes at `currentTime` vs a long TTL (shareable); **V1-d** bucket/user via an `mc` script vs OpenTofu (needs a MinIO provider — MinIO has no AWS IAM API).

- [ ] V1.0 recon (owner, read-only): `ffmpeg -version | head -1`; `docker compose -f infra/local/compose.yml --env-file infra/local/.env ps`; `curl -s -o /dev/null -w 'minio live: %{http_code}\n' http://127.0.0.1:9000/minio/health/live`
- [ ] V1.1 `scripts/media/`: sample video (`testsrc2`, 10 min, 720p, H.264/AAC, `+faststart`); `mc` setup: bucket `movies-media`, read-only user (`s3:GetObject` on the bucket — a presigned URL carries exactly the signer's rights), upload (owner runs)
- [ ] V1.2 API: `src/config/media.ts` (null when unset → 503 `MEDIA_NOT_CONFIGURED`), `GET /v1/movies/:id/playback` (viewer+, 404 unknown movie, `Cache-Control: no-store`), unit tests of a real presign with fake keys (host, TTL, signature); `npm install` of the two `@aws-sdk/*` packages by the owner
- [ ] V1.3 UI: "Watch" on movie details → `<video>`; refresh-on-expiry; dev proxy `/movies-media`
- [ ] V1.4 drill (owner): 200/206 `Content-Range`, seeking, expired → 403, tampered → 403, TTL 30 s → automatic refresh, API metrics show only JSON
- [ ] V1.5 kind (later): Envoy rule `/movies-media` → MinIO (ExternalName, no request timeout), CSP `media-src 'self'`
