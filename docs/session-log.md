# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-14 (session 41) · `x-canary` restriction (option A) implemented, verified in kind, Phase 10 item 2 closed

Branch `p3-session-27-save`, in sync with `origin` before this save (owner pushed). Commits: `c3f8a69` (restriction + CLAUDE.md line), `9211c01` (drill c precondition), `1c5f7e1`, `0d8d3d0` (saves), `00ec3ef` (live results + k6 summary `…06-58-16-174Z-rollout-p10-6-b.json`), this save. Untracked/modified, owner's (not touched): `.env.example` (unreadable in the sandbox); three invalid k6 summaries `docs/perf/runs/2026-12-13T1{3-42-48,4-12-01,4-42-55}*-search-contention.json` (keep or delete — owner).

### Completed
- `x-canary` restriction, steps 1–6 of `phases.md` → Phase 10 item 2: EG `SecurityPolicy` `movies-api-canary-key` (`apiKeyAuth` on rule `canary-header`, `x-canary-key`, `sanitize: true`, Secret `movies/canary-access-keys`), BTP `movies-api-canary` (local 10 req/s per match), `LOG_REDACT` + `x-canary-key` + unit test, `scripts/lib/canary-key.sh`, drills b/c send the key, new `drills/p10-x-canary-key.sh`. Details: `docs/progress/kubernetes.md` → "`x-canary` restriction".
- Owner created the Secret, applied under k6 (`drills/p10-6-b-timeouts.sh`) and ran `drills/p10-x-canary-key.sh` twice (second with `FAIL_CLOSED=1`) → Phase 10 item 2 closed; CLAUDE.md P10.6 line added and updated (owner-approved).
- `drills/p10-6-c-retry-get.sh`: rule-order precondition = prefix of the 5 indexed rules (was an exact 4-name match, stale since `events`/`metrics-deny`).
- Session-40 checkpoint archived to `docs/sessions/archive/2026-12.md` (verified with `cmp`; appended without a `---` separator — left as is, archive is append-only).

### Decisions (owner)
- Rate limit on `canary-header`: 10 req/s per match (effective 70 over 7 matches).
- Strip `x-canary-key` before the upstream → `sanitize: true` (exists in EG v1.9.4).

### Findings (details in `kubernetes.md`)
- Api-key auth runs before the local rate limit: 401s don't consume tokens.
- Missing Secret → policy `Accepted=False/Invalid`, Envoy answers **500** for rule/1 after ≈ 2 s (fail closed); other rules unaffected; recreate → 200 in ≈ 1 s.
- Envoy's 401 has no `WWW-Authenticate` (Envoy behaviour, accepted).
- pino 10.4 redact path `req.headers.x-api-key` (hyphen in dot notation) works — suspicion refuted.
- EG CRs can be validated offline: JSON schemas generated from the pinned CRDs + `kubeconform -strict` (generator not committed).

### Verification
- Assistant: `kubectl kustomize deploy/k8s/gateway`; 4 EG policies `kubeconform -strict` vs pinned CRD schemas (+ negative check); `bash -n` on changed scripts; `npx tsc -p .` OK; `logger.test.ts` 10/10; `npm test` 1138 passed / 221 failed — all in the 11 port-binding files (`listen EPERM`, sandbox).
- Owner (kind): server dry-run clean; apply under `k6:rollout` **0 failed of 18000**; agent via Envoy 200 in 19.8 s; matrix 401/200/429 as expected, `api_key_auth` only on `rule/1` ×7, canary logs: key 0 / header name 0; fail closed proven.
- Not verified: whether canary logs contain request headers at all (needed for the `sanitize` log evidence); route tests after the logger change (`npm test` outside the sandbox); `npm run k8s:validate` (schema download blocked in the sandbox).

### Known issues / carried over
- From session 39: `review-reconciliation.int.test.ts`, `document-topology.int.test.ts`, review int tests not run; `migrate:up` on the app DB; agent targets after the gateway apply; Prometheus not recreated (`ReviewJobsReconciled` / `EnvoyMetricsMissing` never seen live); worker log `reviewPrefetch: 1`; kind image with session-39 code.
- Limits per process (host + kind worker double them); reconciled messages without trace context; `/healthz`, `/readyz` public via Envoy; `/v1/metrics` unauthenticated on the API port; whole-cluster silence not alerted.
- From session 38: trivy gate first GitHub run, UI review draft + P10.7 f retry in the browser, `movies-web` rebuild, P10.7 g drill, canary on `p9.5`, `*.tfplan` to delete.

### Next steps
1. Owner: `grep -c '"x-canary":"always"' <All output dir of p10-x-canary-key.sh>/canary.log` (expect > 0); `npm test` (route tests). New shell → re-export `CANARY_KEY` before drills b/c (Secret stays in kind).
2. Owner (from session 39): `npm run test:integration -- src/workers/review-reconciliation.int.test.ts src/messaging/document-topology.int.test.ts src/modules/reviews src/routes/review-jobs.int.test.ts`; `docker compose -f observability/compose.yml --env-file observability/.env up -d --force-recreate prometheus`; before `npm run migrate:up`: `SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1`; then kind image bump (`newTag`, build, `kind load`, `deploy.sh`).
3. Assistant: next item from `phases.md` → Phase 10 "Open at closure" (item 3: retry budget / circuit breaker) or another phase's list, or the live round (P8 adversarial re-run, P9 HPA timeline, P11 destroy runbook) — owner picks.
