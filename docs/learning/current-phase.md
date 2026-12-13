# Current phase: none selected

_Read at session start. P10.7 app-level write idempotency closed with open items 2026-12-13 (owner; `phases.md` → Phase 10 → P10.7, `docs/progress/kubernetes.md` → P10.7; step f — UI key — done the same day, only drill g open). P13 Angular UI closed with open items 2026-12-12 (`phases.md` → Phase 13, `docs/progress/ui.md`)._

Owner order (2026-12-12): P12 Auth → P13 Angular UI → **selected open items** (done: P10.7 incl. f, P11 trivy gate built) → all live drills at the very end.

**Next task (owner to choose):** the remaining selected open items are all live runs — P8 adversarial re-run (`phases.md` → Phase 8), P9 HPA timeline (Phase 9), P11 destroy runbook (Phase 11). No code-only item is left in the selected list: pick new ones (e.g. from the `phases.md` "Open at closure" lists) or start the live round. Before that (owner): read the first trivy gate run (`ci.yml` job `image`; fill `.trivyignore` only from real findings) and check the open browser items below.

## Open side tasks from 2026-12-13 (details in the linked homes)

- **Reviews on local Ollama** (`de1e256`) → `docs/progress/messaging.md`. (The kind worker runs it since image `live-review.1`.)
- **Ollama concurrency bound** (2026-12-13, owner-approved): review prefetch 1 for `ollama` (`docs/progress/messaging.md` → "Review prefetch per generator"), ingestion embeds ≤ 2 per document (`docs/progress/rag.md` → Ollama contention). Verified (owner, 2026-12-13): `k6:contention` contention p95 911 → 106 ms (100% overlap), ingestion 0 failures, 2.24 s/document. Not done: kind needs a new API/worker image tag to pick it up.
- **Ask answer streaming** `POST /v1/agent/ask/stream` (`933bc30`) → `docs/progress/agent.md` → "Ask streaming". Route tests (`agent.test.ts`, `route-protection.test.ts`) passed (owner, 2026-12-13); the Envoy rule was applied with the gateway kustomization under `k6:rollout` (0 failed, 2026-12-13). Open: buffering through Envoy not checked.
- **Live review text** (approved 2026-12-13: option A Redis Streams, viewer+, `GET /v1/review-events/:id`) → `docs/progress/messaging.md` → "Live review text". Step 1 (`ddd544f`) and step 2 (`cd5cec0`) done; route + integration tests passed (owner); stream verified in kind through Envoy (owner; API tag `live-review.1` — the first `deploy.sh` changed nothing because `newTag` was still `p13.8`); gateway apply under `k6:rollout`: 0 failed of 18001. **Not reported:** UI draft in the browser; kind worker logs free of Redis errors.
- **P10.7 f — UI idempotency key** (`81a7236`) → `docs/progress/ui.md` → Edit. **Not verified:** in the browser (PG stopped → Save → Retry → exactly one new version); kind `movies-web` not rebuilt since.
- **P5.4b reconciliation of stuck review jobs** (2026-12-13, owner-approved, migration `1797171495622`) → `docs/progress/messaging.md` → P5.4b. **Not verified:** `npm run test:integration -- src/workers/review-reconciliation.int.test.ts` + the review int tests; `npm run migrate:up` on the app DB (check first: `SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1` — those get re-enqueued ~15 min after the worker starts); kind needs a new image tag (the migration Job runs from it).

Done the same day (no open items here): UI Ask screen `/ask` (`102484c`), agent thinking switch (`3fe3e4f`), run guide `docs/running.md` (`e26adda`).
