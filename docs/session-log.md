# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-14 (session 41) · `x-canary` restriction implemented (option A), verified in kind, Phase 10 item 2 closed; drill p10-6-c precondition fixed

Branch `p3-session-27-save`. Commits: `c3f8a69` (x-canary restriction + CLAUDE.md line), `9211c01` (drill c precondition), `1c5f7e1` (first save), `00ec3ef` (live results, item 2 closed, k6 summary `…06-58-16-174Z-rollout-p10-6-b.json`), this save. Not pushed: the branch is 7 commits ahead of `origin` before this save (session 39–40 saves + this session). Untracked/modified, owner's (not touched): `.env.example` (unreadable in the sandbox); three invalid k6 summaries `docs/perf/runs/2026-12-13T1{3-42-48,4-12-01,4-42-55}*-search-contention.json` (keep or delete — owner).

### Completed
- `x-canary` restriction, option A, steps 1–6 of `phases.md` → Phase 10 item 2 (`c3f8a69`): SecurityPolicy `movies-api-canary-key` (`apiKeyAuth` on rule `canary-header`, header `x-canary-key`, `sanitize: true`, Secret `movies/canary-access-keys`), BTP `movies-api-canary` (local 10 req/s per match), `LOG_REDACT` + `x-canary-key` + unit test, `scripts/lib/canary-key.sh`, drills b/c send the key, new `drills/p10-x-canary-key.sh`; docs `docs/progress/kubernetes.md` → "`x-canary` restriction", CLAUDE.md P10.6 line (owner-approved).
- `drills/p10-6-c-retry-get.sh`: rule-order precondition = prefix of the 5 indexed rules (was an exact 4-name match, stale since `events`/`metrics-deny`) (`9211c01`).
- Session-40 checkpoint archived to `docs/sessions/archive/2026-12.md` (append verified with `cmp`).
- Owner applied and verified the restriction in kind (`drills/p10-6-b-timeouts.sh`, `drills/p10-x-canary-key.sh` ×2 incl. `FAIL_CLOSED=1`); results recorded (`00ec3ef`) → `docs/progress/kubernetes.md` → "`x-canary` restriction"; Phase 10 item 2 closed; CLAUDE.md line updated.

### Decisions (owner)
- Rate limit on `canary-header`: 10 req/s per match (effective 70 over 7 matches).
- Strip `x-canary-key` before the upstream: yes → `sanitize: true` (field exists in EG v1.9.4).

### Findings
- EG v1.9.4 `install.yaml` re-downloaded, sha256 matched the pin; `SecurityPolicy.spec.apiKeyAuth` has `credentialRefs`, `extractFrom[].headers`, `sanitize`, `forwardClientIDHeader`; `targetRefs[].sectionName` = HTTPRoute rule name (also on BackendTrafficPolicy).
- Suspicion refuted: pino 10.4.0 redact path `req.headers.x-api-key` (dot notation with a hyphen) works — probe + unit test; no change to that path.
- kubeconform can validate EG CRs offline against JSON schemas generated from the pinned CRDs (`additionalProperties: false` added recursively); a misspelled field is rejected. Generator lived in the scratchpad only (not committed).

### Verification
- Assistant: `kubectl kustomize deploy/k8s/gateway` renders (rule order `default canary-header reads slow events metrics-deny`); 4 EG policies `kubeconform -strict` valid vs pinned CRD schemas (+ negative check); `bash -n` on all changed scripts; drill c condition tested on 5 name lists; `npx tsc -p .` OK; `logger.test.ts` 10/10; `npm test` 1138 passed / 221 failed — all 221 in the 11 port-binding files (route tests, `metrics-server`, `redis.test`: `listen EPERM` in the sandbox).
- Not verified: `npm run k8s:validate` (schema download blocked, TLS); CEL rules / controller behaviour (`apply --dry-run=server`); everything in kind; route tests (owner).
- Carried over from session 39: `review-reconciliation.int.test.ts`, `document-topology.int.test.ts`, review int tests; `migrate:up` on the app DB; agent targets after the gateway apply; Prometheus recreated, `ReviewJobsReconciled` / `EnvoyMetricsMissing` firing live; worker log `reviewPrefetch: 1`; kind image with session-39 code.

### Known issues / carried over
- `x-canary` restriction applied + verified in kind (owner, 2026-12-14, later in session 41): apply under k6 0 failed of 18000; 401 without/wrong key; 401s don't consume tokens; burst 14 × 200 / 16 × 429; `api_key_auth` only on `rule/1` ×7; fails closed (500 ≈ 2 s after the Secret is deleted, 200 ≈ 1 s after recreate). Open: canary log-header check (proves `sanitize` only if headers are logged); `npm test` route tests. Envoy 401 has no `WWW-Authenticate`.
- Limits per process (host + kind worker double them); reconciled messages without trace context; `/healthz`, `/readyz` public via Envoy; `/v1/metrics` unauthenticated on the API port; whole-cluster silence not alerted.
- From session 38: trivy gate first GitHub run, UI review draft + P10.7 f retry in the browser, `movies-web` rebuild, P10.7 g drill, canary on `p9.5`, `*.tfplan` to delete.

### Next steps
1. Owner: `git push`; `grep -c '"x-canary":"always"' <All output dir of p10-x-canary-key.sh>/canary.log` (expect > 0); `npm test` (route tests). Secret `canary-access-keys` exists in kind; re-export `CANARY_KEY` in a new shell for drills b/c.
2. Phase 10 item 2 closed (2026-12-14); CLAUDE.md P10.6 line updated.
3. Owner (from session 39): `npm run test:integration -- src/workers/review-reconciliation.int.test.ts src/messaging/document-topology.int.test.ts src/modules/reviews src/routes/review-jobs.int.test.ts`; `docker compose -f observability/compose.yml --env-file observability/.env up -d --force-recreate prometheus`; before `npm run migrate:up`: `SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1`; then kind image bump (`newTag`, build, `kind load`, `deploy.sh`).
4. Next assistant task after that: another item from `phases.md` "Open at closure" (e.g. Phase 10 item 3 retry budget) or the live round (P8 adversarial re-run, P9 HPA timeline, P11 destroy runbook).
