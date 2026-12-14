# Video (media) — progress

_Started: 2026-12-14 · Phase V (owner request 2026-12-14; plan and decisions: `docs/learning/current-phase.md`). Walkthrough for humans (Ukrainian): `docs/video.md`. Code is the source of truth._

## Why

Production-shaped video delivery on the existing stack: the Node API must never carry video bytes (they would pin event-loop time, memory and connections for minutes per viewer). The API signs short-lived URLs and keeps state in PostgreSQL; bytes flow browser ↔ object storage (MinIO) with HTTP Range (206) and multipart uploads, through the UI's own origin (no CORS, CSP `'self'`). Later stages reuse the outbox/queue machinery for transcoding (V3) and add adaptive streaming + QoE (V4).

## Decisions (owner, 2026-12-14; the recommended option each unless noted)

| Id | Decision | Why |
| --- | --- | --- |
| D1 | synthetic video from `ffmpeg` (`testsrc`/`testsrc2`) | no licence; a counter in the frame makes seeking checkable |
| D2 | MinIO from P11, own bucket `movies-media`, own users; OpenTofu state bucket untouched | reuse, least privilege |
| D3 | `@aws-sdk/client-s3` + `s3-request-presigner` (API), `hls.js` (UI, V4), `ffmpeg` (host; worker image in V3) | standard S3 client; SigV4 signing is local |
| D4 | `media_assets` + outbox events (expand-only) | state in PG, events with the state change |
| D5 | scope V1–V4, V5 optional | |
| V1-a | same origin via proxy/edge (`/movies-media/*`) | no CORS, CSP `'self'`, no mixed content in kind. SigV4 signs `Host` → the URL is presigned for the browser's origin and the proxy must keep `Host` (`changeOrigin: false`) |
| V1-b | playback viewer+ | |
| V1-c | TTL 15 min, the player refreshes an expired URL and resumes | a leaked URL is short-lived |
| V1-d | bucket/users via an `mc` script, not OpenTofu | MinIO has no AWS IAM API; a MinIO provider would be a new dependency |
| V1.6 | watch progress on the server (option B over `localStorage`) | cross-device; same transport later carries V4 QoE beacons |
| V2-a | uploads admin only | |
| V2-b | complete takes the parts from `ListParts`, never client ETags | the server does not trust the client about what was stored |
| V2-c | `video.uploaded` via outbox already in V2; `media.transcode` declared without a consumer | relay publishes `mandatory`: an unbound routing key would come back as unroutable |
| V2-d | playback keeps the sample until V3 | an arbitrary upload may not be browser-playable (no faststart, codec) |
| V2-e | ≤ 2 GiB, fixed 16 MiB parts (≤ 128) | S3 needs ≥ 5 MiB parts; bounded part count |

## Identities (least privilege)

A presigned URL carries exactly the signer's rights. root (`infra/local/.env`) is used only by `scripts/media/setup-minio.sh`. Reader `MEDIA_ACCESS_KEY_ID`: `s3:GetObject` on `movies-media/*` (`media-reader-policy.json`) — signs playback URLs. Writer `MEDIA_WRITER_ACCESS_KEY_ID`: Put / AbortMultipartUpload / ListMultipartUploadParts / Get on `movies-media/uploads/*` only (`media-writer-policy.json`) — the API's own S3 calls + part URLs. Config refuses writer = reader. `setup-minio.sh` proves both with PASS/FAIL checks (owner run 2026-12-14: all PASS).

## V1 — playback (done on the host 2026-12-14)

- Sample (`scripts/media/make-sample.sh`): Homebrew `ffmpeg` 9.1 has **no libfreetype** → no `drawtext` → `testsrc` fallback with a whole-second counter (`ffmpeg-full` would give ms + frame). 600 s, 1280×720 30 fps H.264 + AAC, keyframe every 2 s without scene cuts (same GOP grid for V3 HLS), `+faststart` checked by box order (`ftyp moov mdat`). Measured: 63 MB ≈ 880 kbps (the test pattern compresses far below the 2.5 Mbps cap).
- `GET /v1/movies/:id/playback` (viewer+): primary lookup (read-after-write), local SigV4 presign (`src/modules/media/playback-url.ts`, path-style, `requestChecksumCalculation`/`responseChecksumValidation: WHEN_REQUIRED` — SDK ≥ 3.729 would otherwise sign `x-amz-checksum-mode`, which browsers never send → every request 403), `{url, expiresAt, expiresInSeconds, contentType}`, `no-store`; 503 `MEDIA_NOT_CONFIGURED` before any DB access. Unit test re-computes the SigV4 signature from the spec with `node:crypto` (does not trust the SDK).
- Player (`web/…/video-player.ts`, `playback-lease.ts`): the `<video>` element never exposes the HTTP status (403 looks like a network/format error), so expiry is judged from the clock — deadline = response arrival + `expiresInSeconds` on the browser clock (not the server's `expiresAt`: clock skew), 5 s margin. Error after the deadline → new URL, same element, resume at `currentTime`; error before it → message + manual Retry; ≤ 2 refreshes without `loadeddata` (no loop when every URL fails, e.g. secret mismatch).
- Dev proxy `web/proxy.conf.json`: `/movies-media` → `127.0.0.1:9000`, `changeOrigin: false`. The `movies-web` CSP (`default-src 'self'`) already allows same-origin media.

## V1.6 — watch progress

- Table `playback_progress` (migration `1797276516843`): PK `(user_id, movie_id)`, FKs cascade to `app_users`/`movies`, index on `movie_id` (without it every movie DELETE would scan the table for the cascade), CHECKs (duration 0–86400, 0 ≤ position ≤ duration, seq ≥ 0).
- Ordering of heartbeats: upsert `ON CONFLICT … DO UPDATE … WHERE stored.session_id <> EXCLUDED.session_id OR EXCLUDED.seq > stored.seq`. No client clocks (a device whose clock runs ahead would block every other device). A new session always takes over; seeking backwards is a normal write. LAB: a late heartbeat of an old session can take over once; the new session's next heartbeat (≤ 15 s) wins it back.
- Locks: the INSERT branch checks the movie FK with `FOR KEY SHARE` — no conflict with a movie PATCH (`FOR NO KEY UPDATE`); only a movie DELETE waits.
- HOT: no indexed column changes on a heartbeat → updates can be HOT. Integration test: 20/20 HOT in one transaction (`pg_stat_xact_user_tables`) on a fresh table; long-run behaviour on the app DB not reported (V1.4 p.11).
- No app rate limit: the limiter is fail-closed (Redis down → 503) and progress is cheap/free; bounded by the client throttle (≤ 1 per 15 s while playing) and Envoy's local rate limit. LAB: production would add a fail-open per-user limit.
- UI `ProgressReporter` (`watch-progress.ts`): armed only after the start position is applied (otherwise the first heartbeat writes 0 over the saved position — covered by a spec); flush on pause / seeked / `pagehide` / hidden / leaving the page; `keepalive` PUT/DELETE (sendBeacon is POST-only); `ended` → DELETE. `pause` fires before `ended`, so a reordered PUT can recreate the row at the very end — harmless, no "Continue" offer within 15 s of the end.

## V2 — uploads (V2.1 done 2026-12-14; V2.2 drill open)

- Table `media_assets` (migration `1797277908352`): status `uploading|uploaded|aborted|failed`, `upload_id` iff uploading (CHECK), partial unique index `(movie_id) WHERE status='uploading'` = one open upload per movie (decides the start race), FKs: movie cascade, `created_by` → `app_users` without cascade (users are disabled, never deleted), CHECKs size ≤ 2 GiB / part 5–64 MiB, partial index for the stale cleanup.
- Flow and endpoints: `docs/video.md` §7. Same file (size + type) → the same open upload (resume); another file → 409 `UPLOAD_IN_PROGRESS` with the open asset in `data`.
- Part URL (`UploadPartCommand` presigned for the browser's origin) signs `uploadId` + `partNumber`: one URL writes exactly one part of one upload, 15 min.
- Complete: `ListParts` → every part 1..N present, each exactly 16 MiB but the last (the remainder), nothing beyond N → else 409 `UPLOAD_INCOMPLETE {missingParts, badParts}`; `CompleteMultipartUpload`; HEAD size must equal the declared size (else `failed`); then `status='uploaded'` + `INSERT message_outbox (video.uploaded)` in **one transaction**, guarded by `WHERE status='uploading'` → exactly one event even under a concurrent double complete (int test).
- Ordering without a distributed transaction:
  - start: S3 create **before** the INSERT (the row needs `upload_id`) → a crash or a lost race leaves an empty S3 upload without a row → MinIO stale-upload expiry (`stale_uploads_expiry=24h`, `cleanup_interval=6h`, printed by `setup-minio.sh`); the race loser aborts its own upload at once.
  - complete: S3 complete **before** COMMIT → a crash leaves the object + an `uploading` row; the next complete finds no upload, HEADs the object with the declared size and finishes the row (unit test). Upload gone and no object → `failed`, 409 `UPLOAD_LOST`.
- S3 client (`upload-storage.ts`): 2 s connect / 5 s request, `maxAttempts: 3` (SDK backoff with jitter). A retried `CreateMultipartUpload` is not idempotent — at worst an extra empty upload, removed by MinIO's expiry. Only no answer / 5xx → `MediaStorageUnavailableError` → 503 `MEDIA_STORAGE_UNAVAILABLE` + `Retry-After: 2`; an S3 answer such as AccessDenied stays a 500 (configuration error, retrying would not help).
- Worker: declares `media.transcode` (+ `.dlq`, retries 30 s / 2 m / 10 m, `x-delivery-limit` 10) without a consumer; stale cleanup in the retention loop: `uploading` > 24 h → `aborted`, batches of 100, `FOR UPDATE SKIP LOCKED`, DB only (LAB: production would also AbortMultipartUpload with a writer identity).
- UI `UploadRunner`: 4 parts in flight, URLs fetched in batches of 8, part retry ×4 with 1/2/4 s backoff ± 20 % on network / 403 (fresh URL) / 408 / 429 / 5xx, pause = abort in-flight parts and run again later (the server says what is stored), resume after a reload = select the same file, complete → re-upload what the server names (once). `ApiError.data` carries error-body details (409 payloads).
- Metrics: `media_uploads_total{event}`, `media_storage_request_duration_seconds{operation,outcome}`, `media_upload_cleanup_*`.

## Verification log (2026-12-14)

| What | Who | Result |
| --- | --- | --- |
| `npx tsc -p .`, web `tsc` (app + spec), `eslint`/`prettier` on changed web files | assistant | OK after every step |
| Unit: media config 28, playback-url 6 (SigV4 recomputed), progress validation, upload service 19, upload storage 9, topology 20 | assistant | passed |
| Route tests `movie-playback`, `movie-progress`, `media-uploads`, `route-protection` | owner | green (sandbox: `listen EPERM`) |
| Integration `progress.int.test.ts` (ordering, CHECKs, cascades, HOT 20/20, HTTP round trip), `media-assets.int.test.ts` (one open upload, FK/CHECKs, one event under double complete, cascade, stale cleanup) | owner | green |
| `ng test` (player, progress, uploader, runner; details-page specs stub `VideoPlayer`) | owner | green |
| `setup-minio.sh` least-privilege checks (reader + writer) | owner | all PASS |
| Live `curl`: playback 200 `no-store`; Range 206 `bytes 0-1023/66058283`; mid-file 206; no Range 200; tampered 403; unsigned 403; TTL 30 s → 206 then 403 `Request has expired` | owner | as expected |
| V1.4 browser drill (206 + seeking, refresh on expiry, Continue from, DELETE at the end, two windows, only JSON through the API) | owner | "all passed" — p.5 (play vs pause after a refresh) and p.11 (`n_tup_hot_upd`) not reported |
| V2.1 browser upload (63 MB, 4 parts), `media.transcode` declared, `video.uploaded` queued, same file again → no PUTs | owner | OK |
| V2.2 drill (1 GB, pause/resume, reload, offline, abort) | — | **not run** |

## Failure modes and pitfalls seen

- `MEDIA_PUBLIC_ENDPOINT=http://localhost:4200` without the proxy → the URL hits the Angular dev server → plain 404 (not MinIO's XML 403). For `curl` checks without the UI use `http://127.0.0.1:9000`.
- Secret in `.env` ≠ the user in MinIO → every URL 403; the API cannot notice (it never calls MinIO for playback). Re-run `setup-minio.sh` after changing a secret.
- `mc stat` as the reader is denied although GET works (mc makes calls beyond HeadObject; cause not traced, not on the V1 path).
- MinIO binaries: the `minio/stable` tap returns 410; `minio-mc` from homebrew-core is deprecated, disabled 2027-07-17 → replacement needed (Chainguard `minio-client` image or `aws s3api`).
- Angular CLI cannot start in the assistant sandbox (`~/.angular-config.json` unreadable) → `ng test` is owner-run.

## Open items

- V2.2 drill; V1.4 p.5 and p.11 numbers.
- V1.5 kind: Envoy rule `/movies-media` → MinIO (ExternalName, no request timeout, body size for part PUTs), Secret with `MEDIA_*`, NetworkPolicy egress api → 9000, new image tag.
- V3 (transcoding), V4 (hls.js ABR + QoE), V5 optional.
- `.env.example`: `MEDIA_*` names to be added by the owner (sandbox cannot read the file).
