# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-03 (session 15) · P7.6 closed (panels, k6 drills scenario; live drills deferred); P7.4 steps 1–3 (documents table, Qdrant writes, producer)

Branch `p7-rag`. Commits: `7db7aac` (P7.6 step 4 panels), `820f3bd` (P7.6 step 6 k6 drills, P7.6 closed), `b367483` (P7.4 steps 1–2), `61a76af` (P7.4 step 3). Not pushed: everything after `13a180d` (`c5cc0ff` … `61a76af`, 8 commits). **Uncommitted:** this doc save. Untracked, owner's: k6 summaries `docs/perf/runs/2026-12-01T07-4*` (P6.5b) and `2026-12-03T10-*` (today's failed `healthy`/rate-limit runs) — owner decides.

### Completed
- Session start: session-14 checkpoint "step 3 uncommitted" already outdated (`fcb3fe3`).
- P7.6 step 4: Grafana row "RAG answer & rate limiting (P7)" in `movies-api.json` (6 panels).
- P7.6 step 6: `load/k6/rag-answer.ts` (`npm run k6:rag`, modes healthy/flaky/storm/deadline/cancel, `abortOnFail` on the first unexpected response), expected alerts + PromQL in `docs/perf/baseline.md` → P7.6; `rate-limit.ts` `PRE_VUS` max(10, 2×RATE), header corrected. P7.6 closed by the owner with live drills deferred.
- Owner runs found: local `technical_documents_nomic` was empty → owner ran `scripts/test-qdrant-upsert.ts` once (5 points); default k6 question changed to the WAL chunk (context 3 chunks confirmed by the owner's run).
- P7.4 plan + D1–D4 approved; step 1 migration `1796295357874_documents.sql`; step 2 `point-id.ts` (uuid v5), `replaceDocumentChunks`, payload index, double-upsert bug fixed; step 3 `src/modules/documents/` + `scripts/ingest-documents.ts`.
- P7.4 step 4 design (E1–E5) proposed, **not approved** — in `current-phase.md` → P7.4.

### Decisions
- Owner: P7.6 drills deferred (time); P7.4 D1 claim check, D2 CLI producer (no endpoint before auth; auth + Angular frontend planned later), D3 version vs indexed_version, D4 upsert then delete stale; 1 MB content cap.
- Assistant: status derived from versions (no column); SHA-256 in the app (no generated column); `source` must be cwd-relative; new `RagStage` `index`; invalid vectors = permanent `RagUpstreamError`. Why: `docs/progress/rag.md` → Ingestion via queue.

### Verification
- Assistant: `npx tsc -p .` 0; `npx tsc -p load/k6` 0; `k6 inspect` all 5 modes (+ invalid params rejected); `promtool check rules` on the 34 dashboard expressions (wrapped as recording rules) → SUCCESS; dashboard JSON parse + unique ids + no overlap; vitest excl. `src/routes/**`, `metrics-server.test.ts` → 624/624 (48 files); `probe-span-safety` pass; mutation checks `qdrant-document.service.test.ts` 5/5 caught; `ingest-documents.ts --dry-run eval/corpus` → 6 ok, NUL file and `../` path refused.
- Owner: k6 `rate-limit` → limiter green (29 allowed of 30 ± 4), failed only `dropped_iterations` 1 (fixed); `rag-answer healthy` ×3 failed on preconditions (no context, empty collection, stub instead of fault) — no passing drill.
- **Not verified:** migration not applied by the assistant (temporary local PG refused by the owner); `documents.repository.int.test.ts` not run; payload index not created in the real Qdrant; dashboard not seen in Grafana; no RAG alert seen firing; route tests not re-run.

### Known issues
- Don't run the real `ingest-documents.ts` before step 4: no queue bound → relay returns every message, dead-letters after 20 attempts.
- Points from `scripts/test-qdrant-upsert.ts` keep random IDs; re-running it duplicates them once.
- Embedding timing: `embedDocument` records `operation="retrieval"` → ingestion would pollute query-time latency (step 5).
- Carried over: `minScore` 0.65 hypothesis; golden set not reviewed (`rag.md` #21); movies-list SLO silent in a total outage; Ollama timeout vs 5 s search deadline unmeasured; **collector config `c806dce` not validated**; P6 open items; `p6-tracing` not merged to `master`; P5 live drills deferred.

### Next steps
1. Owner: decide P7.4 step 4 E1 (A generalize `ReviewConsumer`, recommended / B copy) and E2–E5 (`current-phase.md` → P7.4).
2. Owner: `npm run migrate:up`; `npm run test:integration`; `node --env-file-if-exists=.env scripts/create-qdrant-collection.ts`; `git push`; decide on the untracked k6 files; `curl -X POST localhost:9090/-/reload`.
3. Assistant: P7.4 step 4 (consumer), then step 5 (metrics/spans/DLQ alert, ingest `operation`), step 6 (owner live run: ingest `eval/corpus`, re-run → unchanged, edit → v2 + stale points gone).
4. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
