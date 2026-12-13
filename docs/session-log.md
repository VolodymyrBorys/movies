# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-13 (session 39) · Ollama concurrency bound, P5.4b review job reconciliation, `any` removed

Branch `p3-session-27-save`. Commits: `67e2d65` (Ollama bound), `996293c` (P5.4b), `1c9cc25` (Redis `unknown` + dead retry cap), `ab3c17c` (PG params `unknown[]`), this save — none pushed (owner). Untracked, owner's: `.env.example` change (unreadable in the sandbox), two k6 summaries `docs/perf/runs/2026-12-13T1{3-42-48,4-12-01}*-search-contention.json` (not committed: both runs invalid, see Findings).

### Completed
- Ollama concurrency: ingestion embeds ≤ 2 per document (`INGEST_EMBED_CONCURRENCY`, hand-written `mapWithConcurrency` in `src/utils/`), review prefetch per generator (`REVIEW_PREFETCH`: ollama 1, gemini/fake 4) → `docs/progress/rag.md` → Ollama contention, `messaging.md` → "Review prefetch per generator".
- P5.4b reconciliation of stuck review jobs: migration `1797171495622` (`state_changed_at`, `reconcile_count`, partial index), every transition sets `state_changed_at`, `src/workers/review-reconciliation.ts` in the retention loop (15 min → re-enqueue via outbox, `failed` after 3), shared `insertReviewRequested`, metrics `review_reconciliation_*` → `messaging.md` → P5.4b.
- No explicit `any` left in non-test `src`: `REDIS.get/set` (`unknown` + stated cast in `movies.service.ts`), `PG.writeQuery/readQuery` params `unknown[]`; dead 5 min cap removed from both `retryDelayMs` (effective 256 s unchanged).
- CLAUDE.md current state updated (P7.4 bound, review prefetch, reconciliation); `implementation-status.md`, `phases.md` (P4 #7, P5.4b, P7 #3), `current-phase.md`.

### Decisions (owner)
- Embed bound N = 2 per document, review prefetch 1 for Ollama (one array `/api/embed` call per batch rejected: holds Ollama for the whole batch).
- P5.4b: migration approved; T = 15 min, max 3 re-enqueues, then `failed` (over "signal only"), run in the existing 10-min loop.

### Findings
- Both `k6:contention` re-runs after `67e2d65` are invalid: `ingest_active{window:contention}` 0 % and 5.6 % (≥ 80 % required) — ingestion did not overlap the window; p95 ~40 ms in both windows says nothing about the bound. Suspects: rounds failing behind `> /dev/null`, the kind worker consuming `documents.ingest`, only one round indexing.
- Reconciliation is a time heuristic: a broker backlog > 15 min (prefetch 1 → 50 reviews ≈ 17 min) gets duplicate messages and, after ≥ 45 min, a false `failed` (no extra generation).
- After `migrate:up` every non-terminal job gets `state_changed_at` = migration time → re-enqueued ~15 min after the new worker starts (real Ollama generations).

### Verification
- Assistant: `npx tsc -p .` clean after each commit; `npm test` 1137 passed (+14 new: `map-with-concurrency` 8, embed-peak regression 1, `review-reconciliation` 5), failures only in the 11 port-binding files (EPERM); embed-peak test mutation-checked (limit 32 → fails `expected 32 to be 2`).
- Owner: reported "все ок" twice without output — not recorded as verification.
- Not verified: `review-reconciliation.int.test.ts` (8 cases) + review int tests after the migration; `migrate:up` on the app DB; a valid `k6:contention` run; worker log `reviewPrefetch: 1` and ≤ 1 unacked on `reviews.generate`; ingest throughput with the bound; kind (new image tag needed for both changes + the migration Job).

### Known issues / carried over
- Limits are per process (host + kind worker double them); no reconciliation alert yet (candidate `increase(review_reconciliation_total[1h]) > 0`); reconciled messages carry no trace context.
- From session 38: trivy gate first GitHub run, UI review draft + P10.7 f retry in the browser, `movies-web` rebuild, P10.7 g drill, canary on `p9.5`, `*.tfplan` to delete.

### Next steps
1. Owner: `git push`; `npm run test:integration -- src/workers/review-reconciliation.int.test.ts src/modules/reviews src/routes/review-jobs.int.test.ts`; before `npm run migrate:up` on the app DB: `SELECT status, count(*) FROM review_jobs WHERE status IN ('queued','running') GROUP BY 1`.
2. Owner: valid `k6:contention` (kind worker scaled to 0, host worker restarted on `67e2d65`+, first ingest round without `> /dev/null`, check `document_ingest_chunks_total` grows); compare contention p95 with 911 ms.
3. Next code-only candidates: integration test of the `documents.ingest` topology (P7 #6), reconciliation alert; or the live round (P8 adversarial, P9 HPA timeline, P11 destroy runbook).
