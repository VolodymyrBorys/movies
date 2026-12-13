# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-13 (session 38, continued) · live review text (Redis Streams → SSE → UI), deployed to kind; P10.7 f (UI idempotency key)

Branch `p3-session-27-save`. Earlier in this session (already pushed by the owner): P10.7 closed (`faebf5e`, `cfdfe14`), trivy gate (`2116eb6`), save `27cd528`. Since then: `ddd544f` (step 1), `cd5cec0` (step 2), `71974ea` (save), `81a7236` (P10.7 f) — pushed by the owner (branch in sync with `origin` before this save); this save not pushed. `.env.example` is the owner's uncommitted change (unreadable in the sandbox, untouched).

### Completed
- Live review text, step 1: generators report text via `onDelta` (Ollama streams, fake in word pieces, Gemini stub never); the review handler writes `attempt`/`delta`/`end` per claimed attempt to Redis Stream `reviews:stream:{jobId}` (best-effort, batched 100 ms / 64 chars, `MAXLEN ~2000` + `EXPIRE 1h`, own Redis client in the worker); `GET /v1/review-events/:id` (viewer+) replays/tails it as SSE, `done` always from PostgreSQL; metrics `review_stream_*`.
- Step 2: HTTPRoute rule `events` (rule/4, 160 s, no retries), worker egress 6379, UI draft in `review-panel` (`ReviewEventsApi`: HttpClient + `SseParser` with ids, reconnect with `Last-Event-ID`, fallback to polling, `REVIEW_LIVE_TEXT`); kind API tag `live-review.1`.
- P10.7 f: the UI sends `Idempotency-Key` on the status PATCH (its only write); key per intended change (movie, status, If-Match); uncertain outcomes (0/5xx) retried 2× automatically with the same key (backoff + jitter, `Retry-After` wins), then a "Retry" button; 412/404/403/4xx never retried (`web/src/app/features/movies/save-retry.ts`).
- Trivy gate: pushed; first GitHub run result not reported.

### Decisions (owner)
- Option A (Redis Streams) over a PG column or RabbitMQ; viewer+; own path prefix `/v1/review-events` (Gateway API regex precedence is implementation-specific).
- P10.7 f retry policy: automatic retries + "Retry" button (owner, over button-only) — the documented UI rule "no automatic retries" now has this one exception (in the page, not the interceptor).
- Assistant choices (stated, not objected to): `XRANGE` polling every 300 ms instead of a blocking `XREAD` (shared client, 100 ms timeout); UI on HttpClient instead of `EventSource` (interceptor/401, testability; reconnect by hand).

### Findings
- The worker had no Redis connection before (cache invalidation runs in the API process): live text added a worker → Redis dependency (NetworkPolicy, own client, startup not blocked).
- First `deploy.sh` after the image build changed nothing: `newTag` was still `p13.8` → API answered `ROUTE_NOT_FOUND` through Envoy. The tag lives only in `deploy/k8s/shared/kustomization.yaml`.
- With the key, a retry of an attempt that committed gets the stored 200 (replay) instead of a 412 against our own change — the UI-visible benefit of P10.7.
- Tooling incident: a Python edit (`open(p,'w').write(open(p).read())`) truncated `movie-details-page.ts`; restored from HEAD (the file had no other changes) and the edits re-applied. Never open a file for writing and reading in one expression.
- zsh treats `?` in an unquoted URL as a glob ("no matches found") — quote URLs in commands given to the owner.

### Verification
- Assistant: `npx tsc -p .`; `npm test` 1123 passed, failures only in the 11 port-binding files (EPERM; incl. the new `src/routes/review-events.test.ts`); `ng test` 122/122 → 140/140 after P10.7 f, `ng lint`, prettier; `kubectl kustomize deploy/k8s/{gateway,app}` render.
- Owner: route tests (`review-events.test.ts`, `route-protection.test.ts`) and integration `review-stream.int.test.ts` passed; kind: stream through Envoy `attempt` → `delta` → `done`; gateway apply under `k6:rollout` 18001/18001, 0 failed.
- Not verified: UI draft in the browser; P10.7 f in the browser (PG stopped → Save → Retry → one new version); kind `movies-web` not rebuilt since P10.7 f; worker logs in kind free of Redis errors; trivy gate on GitHub; kubeconform (sandbox cannot fetch schemas).

### Known issues / carried over
- `http_requests_total`/duration count a review stream as one long 200 (LAB, like Ask streaming); per-process stream cap (replicas × 50).
- P10.7 open: g (drill) only. Trivy: `.trivyignore` empty until a real scan is read.
- Carried: Ask streaming Envoy route applied with this gateway apply (rule `slow` match) — buffering through Envoy for Ask still not checked; review worker prefetch 4 on one GPU; canary still on `p9.5`; P13/P12/P1–P11 open items (`ui.md`, `auth.md`, `phases.md`).

### Next steps
1. Owner: `git push` (this save); rebuild `movies-web` + `kubectl -n movies rollout restart deploy/movies-web`; check the review draft and the PATCH retry in the browser; read the first trivy gate run.
2. Owner decision: next selected open item — P8 adversarial re-run, P9 HPA timeline, P11 destroy runbook (all live); live drills last. No code-only items left in the selected list (choose new ones).
