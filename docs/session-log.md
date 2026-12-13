# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-13 (session 38) · P10.7 closed (cleanup + UI key), trivy gate, live review text (Redis Streams → SSE → UI)

Branch `p3-session-27-save`. Commits: `faebf5e` (P10.7 d cleanup), `cfdfe14` (P10.7 closure), `2116eb6` (trivy gate), `ddd544f` + `cd5cec0` (live review text steps 1–2), `81a7236` (P10.7 f), saves `27cd528`, `71974ea`, `796f0f5` — all pushed by the owner; this save not pushed. `.env.example` = the owner's uncommitted change (unreadable in the sandbox, untouched).

### Completed
- P10.7 d: worker cleanup of expired idempotency keys (`src/workers/idempotency-cleanup.ts`, batches of 1000, SKIP LOCKED); P10.7 closed with open items → `phases.md` → Phase 10 → P10.7.
- P10.7 f: UI sends `Idempotency-Key` on the status PATCH; uncertain outcomes (0/5xx) retried 2× with the same key, then "Retry"; 4xx never retried (`web/src/app/features/movies/save-retry.ts`). Only drill g open.
- P11 open item 3: trivy gate in `ci.yml` job `image` (CRITICAL, fixable, every PR/push) + `.trivyignore` (rules only, empty).
- Live review text: worker → Redis Stream `reviews:stream:{jobId}` → `GET /v1/review-events/:id` (SSE, viewer+) → UI draft; HTTPRoute rule `events` (rule/4); worker egress 6379; kind API tag `live-review.1`.

### Decisions (owner; reasoning in the linked homes)
- Trivy: CRITICAL only, fixable only, gate on every push; red from the daily DB accepted → `docs/progress/cloud.md` §7.
- Live text: Redis Streams (not a PG column / RabbitMQ), viewer+, own prefix `/v1/review-events` → `docs/progress/messaging.md` → "Live review text".
- P10.7 f: automatic retries + "Retry" button (over button-only) → `docs/progress/ui.md` → Edit.
- Assistant choices, stated and not objected to: `XRANGE` polling instead of blocking `XREAD`; UI on HttpClient + `SseParser` instead of `EventSource`.

### Findings
- Cleanup vs key takeover is safe under READ COMMITTED (SKIP LOCKED + `FOR UPDATE` re-check) — `kubernetes.md` → P10.7.
- The worker had no Redis before; live text added that dependency (NetworkPolicy, own client, startup not blocked).
- First `deploy.sh` changed nothing: `newTag` was still `p13.8` → `ROUTE_NOT_FOUND` through Envoy.
- With the key, a retry of a committed attempt gets the replayed 200 instead of a 412 against our own change.
- `npx vitest -c vitest.integration.config.ts …` without `.env` fails at startup; use `npm run test:integration -- <file>`. zsh globs `?` in unquoted URLs.
- Tooling incident: a Python one-liner opened a file for write before reading it and truncated `movie-details-page.ts`; restored from HEAD, edits re-applied.

### Verification
- Assistant: `npx tsc -p .` clean; `npm test` 1123 passed, failures only in the 11 port-binding files (EPERM); `ng test` 140/140, `ng lint`, prettier; `ci.yml` YAML parse + trivy flags vs local 0.77.0 `--help`; `kubectl kustomize deploy/k8s/{gateway,app}` render.
- Owner: `idempotency-cleanup.int.test.ts`, `review-stream.int.test.ts` passed; route tests `movies`/`agent`/`route-protection`/`review-events` passed; kind: review stream through Envoy `attempt` → `delta` → `done`; gateway apply under `k6:rollout` 18001/18001, 0 failed.
- Not verified: trivy gate on GitHub; UI review draft and P10.7 f retry in the browser; kind `movies-web` not rebuilt since P10.7 f; kind worker logs free of Redis errors; Ask stream buffering through Envoy; kubeconform and actionlint (unavailable in the sandbox).

### Known issues / carried over
- A review stream counts as one long 200 in `http_requests_total` (LAB); stream cap per process (replicas × 50).
- Review worker prefetch 4 → up to 4 Ollama calls on one GPU next to the agent.
- P10.7 g drill; canary on `p9.5`; `*.tfplan` to delete; P13/P12/P1–P11 open items (`ui.md`, `auth.md`, `phases.md`).

### Next steps
1. Owner: `git push`; read the first trivy gate run (fix or reasoned, expiring `.trivyignore` entry); rebuild `movies-web` + `kubectl -n movies rollout restart deploy/movies-web`; check the review draft and the PATCH retry in the browser.
2. Owner decision: no code-only item left in the selected list — pick new open items (`phases.md` "Open at closure") or start the live round (P8 adversarial re-run, P9 HPA timeline, P11 destroy runbook, then all drills).
