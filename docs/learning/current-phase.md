# Current phase: none selected

_Read at session start. P10.7 app-level write idempotency closed with open items 2026-12-13 (owner; `phases.md` → Phase 10 → P10.7, `docs/progress/kubernetes.md` → P10.7; step f — UI key — done the same day, only drill g open). P13 Angular UI closed with open items 2026-12-12 (`phases.md` → Phase 13, `docs/progress/ui.md`)._

Owner order (2026-12-12): P12 Auth → P13 Angular UI → **selected open items** (done: P10.7 incl. f, P11 trivy gate built; session 39 added: Ollama bound, P5.4b, `/v1/metrics` edge block, `EnvoyMetricsMissing`, documents topology int test) → all live drills at the very end.

**Next task:** finish the **board rank rollout** below (owner: integration tests + app-DB migrations/backfill → assistant: contract step 5). Then another item from the `phases.md` "Open at closure" lists or the live round (P8 adversarial re-run, P9 HPA timeline, P11 destroy runbook). Owner backlog of sessions 39–41: `docs/session-log.md` → Known issues.

Done 2026-12-14 (session 41): **`x-canary` restriction** (option A: api key + 10 req/s per match) — applied and verified in kind by the owner (`docs/progress/kubernetes.md` → "`x-canary` restriction"; open there: canary log-header check, route tests).
Done 2026-12-14 (session 42): **trivy gate first run** red → cross-spawn bumped, 4 nginx CVEs accepted until 2026-12-28 → green on PR #24 (`docs/progress/cloud.md` §7).

## Board rank rollout (owner request 2026-12-14; merged in PR #24)

Board view with Jira-like columns per status and manual card order. Design and decisions: `docs/progress/postgres.md` → "Board rank"; UI: `docs/progress/ui.md` → "Board view"; rollout order + owner commands: `docs/practices.md` §3 (single home of the steps' state).

- [x] 1 Expand migration `1797232821405` (nullable `rank numeric`, `movies_rank_finite` NOT VALID)
- [x] 2 Dual write (INSERT / status change → top of the column)
- [x] 3 Backfill script `scripts/backfill-movie-rank.ts` (no version bump — owner)
- [x] 4 Index migration `1797233377065` (CONCURRENTLY `(status, rank, id)`)
- [x] Owner: integration tests (`movies-board`, `movies`, `rank-backfill`) + route tests `movies.test.ts` — passed 2026-12-14 after fixing a 500 on every PATCH (`42P08`, `$2` varchar vs text; PR #26)
- [x] Owner: app DB — P5.4b, rank column, backfill (1 000 009 rows ranked, 0 NULL), index (`indisvalid = true`) — 2026-12-14. Open: HOT/dead tuples after the backfill (`n_tup_upd`, `n_tup_hot_upd`, `n_dead_tup`), `EXPLAIN` of a column page (query in `docs/practices.md` §3 — the first attempt sorted the unaliased `rank::text` column)
- [x] 5 Contract: migrations `1797237973392` (5a) / `1797237973393` (5b), backfill script/module + transitional tests deleted (2026-12-14). Owner: int tests passed (after `TRUNCATE` of `movies_test`: leftover NULL-rank rows failed 5b's VALIDATE with 23514 — rolled back cleanly); app DB `\d movies` → `rank numeric NOT NULL DEFAULT (- EXTRACT(epoch FROM clock_timestamp()))`, `movies_rank_finite` validated
- [x] 6 API: board read + `position` move
- [x] 7 UI board (`?view=board`)
- [x] Owner: kind image bump (`movies:board-rank.1` + `movies-web` rebuilt, 2026-12-14; migrate Job completed, API/web pods ready) and board working in the browser via `https://127.0.0.1:8443` (owner, 2026-12-14). Not reported: "Move…" keyboard path, 409 reload with two tabs, CSP console with the CDK drag preview

## Open side tasks from 2026-12-13 (details in the linked homes)

- **Reviews on local Ollama** (`de1e256`) → `docs/progress/messaging.md`. (The kind worker runs it since image `live-review.1`.)
- **Ollama concurrency bound** (2026-12-13, owner-approved): review prefetch 1 for `ollama` (`docs/progress/messaging.md` → "Review prefetch per generator"), ingestion embeds ≤ 2 per document (`docs/progress/rag.md` → Ollama contention). Verified (owner, 2026-12-13): `k6:contention` contention p95 911 → 106 ms (100% overlap), ingestion 0 failures, 2.24 s/document. Not done: kind needs a new API/worker image tag to pick it up; worker log `reviewPrefetch: 1` not reported.
- **Ask answer streaming** `POST /v1/agent/ask/stream` (`933bc30`) → `docs/progress/agent.md` → "Ask streaming". Route tests (`agent.test.ts`, `route-protection.test.ts`) passed (owner, 2026-12-13); the Envoy rule was applied with the gateway kustomization under `k6:rollout` (0 failed, 2026-12-13). Open: buffering through Envoy not checked.
- **Live review text** (approved 2026-12-13: option A Redis Streams, viewer+, `GET /v1/review-events/:id`) → `docs/progress/messaging.md` → "Live review text". Step 1 (`ddd544f`) and step 2 (`cd5cec0`) done; route + integration tests passed (owner); stream verified in kind through Envoy (owner; API tag `live-review.1` — the first `deploy.sh` changed nothing because `newTag` was still `p13.8`); gateway apply under `k6:rollout`: 0 failed of 18001. **Not reported:** UI draft in the browser; kind worker logs free of Redis errors.
- **P10.7 f — UI idempotency key** (`81a7236`) → `docs/progress/ui.md` → Edit. **Not verified:** in the browser (PG stopped → Save → Retry → exactly one new version); kind `movies-web` not rebuilt since.
- **P5.4b reconciliation of stuck review jobs** (2026-12-13, owner-approved, migration `1797171495622`) → `docs/progress/messaging.md` → P5.4b; alert `ReviewJobsReconciled`. **Not verified:** `npm run test:integration -- src/workers/review-reconciliation.int.test.ts` + the review int tests; `npm run migrate:up` on the app DB (check first: `SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1` — those get re-enqueued ~15 min after the worker starts); kind needs a new image tag (the migration Job runs from it).
- **`/v1/metrics` blocked at the edge** (`d510401`, rule `metrics-deny`) → `docs/progress/auth.md` → Open items. Verified live (owner): 404 + `ROUTE_NOT_FOUND`, also with `x-canary`. Not reported: agent targets still up.
- **Alerts `ReviewJobsReconciled`, `EnvoyMetricsMissing`** → `docs/progress/observability.md` (runbooks). promtool-tested; Prometheus not recreated, never seen firing live.
- **Documents topology int test** (`6d9db8c`, `src/messaging/document-topology.int.test.ts`) — not run (owner).

Done the same day (no open items here): UI Ask screen `/ask` (`102484c`), agent thinking switch (`3fe3e4f`), run guide `docs/running.md` (`e26adda`); `trust proxy` recorded as not applicable in kind (`auth.md` → Open items).
