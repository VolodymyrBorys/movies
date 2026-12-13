# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-13 (session 39) · Ollama concurrency bound (measured), P5.4b reconciliation + alert, `/v1/metrics` blocked at the edge, `EnvoyMetricsMissing`, `any` removed, documents topology int test

Branch `p3-session-27-save`. Commits: `67e2d65` (Ollama bound), `996293c` (P5.4b), `1c9cc25` (Redis `unknown` + dead retry cap), `ab3c17c` (PG params `unknown[]`), `38d0038` + `d0622d7` (saves), `9f670f1` (alert `ReviewJobsReconciled`), `6d9db8c` (documents topology int test), `d510401` (`/v1/metrics` edge block), `7a5cab8` (contention loop fix), `3b762ef` (contention result), `e81fee8` (save), `6ec808f` (`EnvoyMetricsMissing` + `trust proxy` decision), this save — none pushed (owner). Untracked, owner's: `.env.example` change (unreadable in the sandbox); three invalid k6 summaries `docs/perf/runs/2026-12-13T1{3-42-48,4-12-01,4-42-55}*-search-contention.json` (not committed; delete or keep — owner).

### Completed
- Ollama concurrency: ingestion embeds ≤ 2 per document (`INGEST_EMBED_CONCURRENCY`, hand-written `mapWithConcurrency` in `src/utils/`), review prefetch per generator (`REVIEW_PREFETCH`: ollama 1, gemini/fake 4). **Measured (owner):** search p95 during ingestion 911 → 106 ms (baseline 48 ms), max 1.1 s → 124 ms, 0 × 504, overlap 100% → `docs/perf/baseline.md` → P7.4 Ollama contention.
- `k6:contention` procedure fixed (`load/k6/search-contention.ts` header): kind worker scaled to 0, each ingest round waits until the host worker indexed all 6 files (no overlapping rounds).
- P5.4b reconciliation of stuck review jobs: migration `1797171495622` (`state_changed_at`, `reconcile_count`, partial index), every transition sets `state_changed_at`, `src/workers/review-reconciliation.ts` in the retention loop (15 min → re-enqueue via outbox, `failed` after 3), shared `insertReviewRequested`, metrics `review_reconciliation_*`, alert `ReviewJobsReconciled` (+ promtool test, runbook) → `messaging.md` → P5.4b.
- `/v1/metrics` blocked at the edge: HTTPRoute rule `metrics-deny` (rule/5, `Exact /v1/metrics`) → Envoy Gateway `HTTPRouteFilter` `directResponse` 404 with the API's `ROUTE_NOT_FOUND` body (`deploy/k8s/gateway/metrics-deny-filter.yaml`) → `auth.md` → Open items.
- Alert `EnvoyMetricsMissing` (`envoy.rules.yml`, critical, 5m): `count by (cluster) (up{cluster!=""}) unless on (cluster) count by (cluster) (up{job="envoy"} == 1)` — cluster heartbeat minus a healthy Envoy target; silent when kind is off; promtool tests + runbook (P10 open item 5).
- No explicit `any` left in non-test `src` (`REDIS.get/set` → `unknown` + stated cast; `PG.*Query` params `unknown[]`); dead 5 min cap removed from both `retryDelayMs` (effective 256 s unchanged).
- `src/messaging/document-topology.int.test.ts` (P7 #6): routing + isolation from review queues, DLQ rejected / delivery-limit, retry TTL, `QueueConsumer` retry publish.
- CLAUDE.md current state updated (P7.4 bound + result, review prefetch, reconciliation, rule `metrics-deny`); `implementation-status.md`, `phases.md`, `current-phase.md`, `learning-roadmap.md`.

### Decisions (owner)
- Embed bound N = 2 per document, review prefetch 1 for Ollama (one array `/api/embed` call per batch rejected: holds Ollama for the whole batch).
- P5.4b: migration approved; T = 15 min, max 3 re-enqueues, then `failed` (over "signal only"), run in the existing 10-min loop.
- `/v1/metrics`: block at the edge (option A) over a separate metrics port (B); probes stay public (drills).
- `trust proxy` behind Envoy: not applicable in kind (recorded in `auth.md` → Open items) — the client IP is lost before Envoy (Docker NAT + `externalTrafficPolicy: Cluster` SNAT), so nothing would change or be testable, and a wrong setting would allow `X-Forwarded-For` spoofing (fresh login bucket per request); real fix only with a real LB + `ClientTrafficPolicy.clientIPDetection`.

### Findings
- Three `k6:contention` runs failed the overlap control (0–5.6%) because of the procedure, not the bound: the kind worker (replicas 1) took 4 of 6 documents of a round, and `--force; sleep 1` rounds superseded each other in the queue (`superseded` 40) — ~one real indexing round per loop.
- The feared regression (bound → slow ingestion → deadline → retries) did not happen: 28 indexed, 0 failed/exhausted/retry, avg 2.24 s vs 2.05 s per document → Ollama serves embeds almost serially; the bound removed queueing, not throughput.
- Envoy Gateway `HTTPRouteFilter` schema checked against the pinned EG v1.9.4 `install.yaml` (sha256 matches `install.sh`).
- Reconciliation is a time heuristic: a broker backlog > 15 min (prefetch 1 → 50 reviews ≈ 17 min) gets duplicate messages and, after ≥ 45 min, a false `failed` (no extra generation). After `migrate:up` every non-terminal job is re-enqueued ~15 min after the new worker starts.

### Verification
- Assistant: `npx tsc -p .` clean after each commit; `npm test` 1137 passed (+14 new), failures only in the 11 port-binding files (EPERM); embed-peak test mutation-checked (limit 32 → fails); `promtool check rules` (movies 22, envoy 2) + `test rules` SUCCESS (`ReviewJobsReconciled` mutation check not run: command denied; `EnvoyMetricsMissing` mutation-checked: without `== 1` the test fails); `kubectl kustomize deploy/k8s/gateway` renders; `npm run k6:typecheck`.
- Owner: `/v1/metrics` through Envoy → 404 + `ROUTE_NOT_FOUND` (also with `x-canary: always`), `/v1/movies` → 200; valid `k6:contention` run (`runs/2026-12-13T14-55-59-843Z-search-contention.json`); worker metrics after an ingest round. Several "все ок" without output — not recorded as verification.
- Not verified: `document-topology.int.test.ts` (6) and `review-reconciliation.int.test.ts` (8) + review int tests; `migrate:up` on the app DB; agent targets after the gateway apply; Prometheus recreated with the new rules / `ReviewJobsReconciled` and `EnvoyMetricsMissing` firing live; worker log `reviewPrefetch: 1`; kind (new image tag needed for the bound, reconciliation and the migration Job); one contention run per condition, 2 req/s only.

### Known issues / carried over
- Limits are per process (host + kind worker double them); reconciled messages carry no trace context; `ReviewJobsReconciled` not inhibited by its causes (different timing; symptoms are never suppressed, P1.1); `/healthz`, `/readyz` still public through Envoy; `/v1/metrics` still unauthenticated on the API port itself.
- From session 38: trivy gate first GitHub run, UI review draft + P10.7 f retry in the browser, `movies-web` rebuild, P10.7 g drill, canary on `p9.5`, `*.tfplan` to delete.

### Next steps
1. Owner: `git push`; `npm run test:integration -- src/workers/review-reconciliation.int.test.ts src/messaging/document-topology.int.test.ts src/modules/reviews src/routes/review-jobs.int.test.ts` (report the `Tests …` line); recreate Prometheus (`docker compose -f observability/compose.yml --env-file observability/.env up -d --force-recreate prometheus`); check agent targets `movies-api` (`cluster="kind-movies"`) up.
2. Owner: before `npm run migrate:up` on the app DB: `SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1`; then kind image bump (`newTag`, build, `kind load`, `deploy.sh`).
3. Optional drill (owner): `kubectl -n envoy-gateway-system scale deploy -l gateway.envoyproxy.io/owning-gateway-name=movies --replicas=0` → `EnvoyMetricsMissing` after ~5 min (:8443 down meanwhile) → `--replicas=1`.
4. Next task: pick new items from `phases.md` "Open at closure" (e.g. P10 `x-canary` restriction) or start the live round (P8 adversarial, P9 HPA timeline, P11 destroy runbook, then all drills).
