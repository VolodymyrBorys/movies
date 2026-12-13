# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-13 (session 39) · Ollama concurrency bound (measured), P5.4b reconciliation + alert, `/v1/metrics` blocked at the edge, `EnvoyMetricsMissing`, `any` removed

Branch `p3-session-27-save`. Commits: `67e2d65` (Ollama bound), `996293c` (P5.4b), `1c9cc25` + `ab3c17c` (`any` removed), `9f670f1` (`ReviewJobsReconciled`), `6d9db8c` (documents topology int test), `d510401` (`/v1/metrics` edge block), `7a5cab8` (contention loop fix), `3b762ef` (contention result), `6ec808f` (`EnvoyMetricsMissing`, `trust proxy` decision), saves `38d0038` `d0622d7` `e81fee8` `7da4a33` + this save — none pushed (owner). Untracked, owner's: `.env.example` change (unreadable in the sandbox); three invalid k6 summaries `docs/perf/runs/2026-12-13T1{3-42-48,4-12-01,4-42-55}*-search-contention.json` (keep or delete — owner).

### Completed
- Ollama: ingestion embeds ≤ 2 per document (`mapWithConcurrency`), review prefetch 1 for `ollama` → `rag.md`, `messaging.md`; measured → `docs/perf/baseline.md` → P7.4.
- `k6:contention` procedure fixed (script header: kind worker to 0, back-to-back rounds).
- P5.4b reconciliation of stuck review jobs (migration `1797171495622`, `src/workers/review-reconciliation.ts`) + alert `ReviewJobsReconciled` → `messaging.md` → P5.4b.
- `/v1/metrics` → 404 at the edge (HTTPRoute rule/5 `metrics-deny`, `HTTPRouteFilter` `directResponse`) → `auth.md`.
- Alert `EnvoyMetricsMissing` (cluster heartbeat `unless` healthy Envoy target) → `observability.md`.
- No explicit `any` in non-test `src`; dead 5 min cap in `retryDelayMs` removed.
- `src/messaging/document-topology.int.test.ts` (P7 #6).
- CLAUDE.md current state updated (owner-approved each time).

### Decisions (owner; reasoning in the linked homes)
- Embed bound 2 per document, review prefetch 1 on Ollama (array `/api/embed` per batch rejected) → `rag.md`.
- P5.4b: migration, T = 15 min, 3 re-enqueues then `failed`, in the 10-min loop → `messaging.md`.
- `/v1/metrics`: edge block (A) over a separate metrics port (B) → `auth.md`.
- `trust proxy`: not applicable in kind (client IP lost before Envoy) → `auth.md` → Open items.
- Pending: `x-canary` restriction option A (SecurityPolicy `apiKeyAuth` on rule `canary-header`) proposed, **not approved** → `phases.md` → Phase 10 item 2.

### Findings
- Contention p95 during ingestion 911 → 106 ms (baseline 48 ms), 0 × 504, overlap 100%; ingestion 2.24 vs 2.05 s/document, 0 failures → Ollama near-serial, the bound removed queueing.
- Three earlier contention runs invalid from the procedure: kind worker consumed documents, `sleep 1` rounds superseded each other (`superseded` 40).
- EG `HTTPRouteFilter`/`SecurityPolicy` schemas checked against the pinned EG v1.9.4 `install.yaml` (sha256 = `install.sh`).

### Verification
- Assistant: `npx tsc -p .` clean after each code commit; `npm test` 1137 passed (+14 new), failures only in the 11 port-binding files (EPERM); embed-peak test and `EnvoyMetricsMissing` test mutation-checked; `promtool check/test rules` (movies, envoy) SUCCESS; `kubectl kustomize deploy/k8s/gateway`; `npm run k6:typecheck`.
- Owner: `/v1/metrics` via Envoy 404 + `ROUTE_NOT_FOUND` (also with `x-canary`), `/v1/movies` 200; valid `k6:contention` run (`runs/2026-12-13T14-55-59-843Z-…`); worker ingest metrics. Several "все ок" without output — not recorded as verification.
- **Not verified:** `review-reconciliation.int.test.ts` (8), `document-topology.int.test.ts` (6), review int tests; `migrate:up` on the app DB; agent targets after the gateway apply; Prometheus recreated with the new rules, both alerts firing live; worker log `reviewPrefetch: 1`; kind image with this session's code; `ReviewJobsReconciled` mutation check (command denied).

### Known issues / carried over
- Limits per process (host + kind worker double them); reconciled messages without trace context; `/healthz`, `/readyz` public via Envoy; `/v1/metrics` unauthenticated on the API port; whole-cluster silence not alerted.
- From session 38: trivy gate first GitHub run, UI review draft + P10.7 f retry in the browser, `movies-web` rebuild, P10.7 g drill, canary on `p9.5`, `*.tfplan` to delete.

### Next steps
1. Owner: `git push`; `npm run test:integration -- src/workers/review-reconciliation.int.test.ts src/messaging/document-topology.int.test.ts src/modules/reviews src/routes/review-jobs.int.test.ts` (report `Tests …`); `docker compose -f observability/compose.yml --env-file observability/.env up -d --force-recreate prometheus`; agent targets `movies-api` (`cluster="kind-movies"`) up.
2. Owner: before `npm run migrate:up` on the app DB: `SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1`; then kind image bump (`newTag`, build, `kind load`, `deploy.sh`).
3. Owner decision: approve or reject `x-canary` option A (`phases.md` → Phase 10 item 2); otherwise next item from "Open at closure" or the live round.
4. Optional drill: `kubectl -n envoy-gateway-system scale deploy -l gateway.envoyproxy.io/owning-gateway-name=movies --replicas=0` → `EnvoyMetricsMissing` after ~5 min (:8443 down) → `--replicas=1`.
