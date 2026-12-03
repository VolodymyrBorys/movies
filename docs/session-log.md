# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-03 (session 16) · P7.4 closed (consumer, observability, live run)

Branch `p7-rag`. Commits: `5ffa8c8` (step 4 consumer), `e4465a0` (step 5 metrics/spans/alerts), `75faf63` (`movies-cli` service name for the producer CLI); closing docs = this save. Not pushed (owner). Untracked, owner's: k6 summaries in `docs/perf/runs/` (`2026-12-01T07-4*`, `2026-12-03T10-*`).

### Completed
- Session start: session-15 checkpoint consistent with git (`ac17a3a`).
- P7.4 step 4 (owner approved E1 = A, E2–E5): `QueueConsumer` extracted from `ReviewConsumer` (review tests unchanged), `assertWorkQueueTopology` + `documents.ingest` topology, `document-ingestion.repository.ts`, `document-ingest-handler.ts`, worker wiring (consumer only with Ollama), Gemini stub refusal typed permanent.
- P7.4 step 5: `document_ingest_*` metrics, embed `operation="ingest"`, Qdrant writes as stage `index`, spans `document ingest {delivery,claim,index,retry}`, alerts `DocumentIngestDeadLetterQueueNotEmpty`, `DocumentIngestFailures` + runbooks.
- `SERVICE_NAME=movies-cli` + `npm run ingest:documents` (CLI logs no longer labelled `movies-api`); `migrate` needs nothing (console logging, no `service` field).
- P7.4 step 6 (owner live run): 6 docs v1 indexed (297 chunks), re-run unchanged, `tracing.md` v2 (123 chunks) → v3 (95), Qdrant 95 points / 0 of other versions; avg 2.05 s per document, embed ≈ 98% of it.

### Decisions
- Owner: E1 = A (shared consumer), E2–E5 as proposed; close P7.4 after the live run.
- Assistant: given-up versions acked (state in `failed_version`) → separate `DocumentIngestFailures` alert; no consumers-missing / backlog alert (consumer absent by design without Ollama; thresholds after numbers); deadline 120 s / lease 180 s kept (≈ 50 s extrapolated for 1 MB). Why: `docs/progress/rag.md` → Ingestion via queue.

### Verification
- Assistant: `npx tsc -p .` 0; vitest excl. `src/routes/**`, `metrics-server.test.ts` → 677/677; handler mutations 7/7, alert mutations 5/5 caught; `promtool check rules` + `test rules` (4 files) SUCCESS; `probe-span-safety` pass; `ingest:documents --dry-run eval/corpus` 6 ok.
- Owner: live run above (logs, SQL, Qdrant counts, worker `/metrics`).
- **Not verified / not reported:** `npm run test:integration` incl. `documents.repository.int.test.ts` and `document-ingestion.repository.int.test.ts`; payload index creation; new alerts not loaded/seen firing; route tests not re-run; no broker integration test for the document topology; no Grafana panels for ingestion.

### Known issues
- Ollama contention (hypothesis): ingestion sends up to 32 concurrent embeds (0.61 s per call = queueing); query-time embeds of search/answer share that queue and may hit the 5 s search deadline during an ingest.
- Fencing by lease only (`// LAB:` in the handler); no reconciliation of pending documents after a DLQ'd message (fix: `--force`).
- Live collection holds the 5 random-ID points of `scripts/test-qdrant-upsert.ts`.
- Carried over: `minScore` 0.65 hypothesis; golden set not reviewed (`rag.md` #21); movies-list SLO silent in a total outage; **collector config `c806dce` not validated**; P6 open items; `p6-tracing` not merged to `master`; P5 and P7.6 live drills deferred.

### Next steps
1. Owner: `npm run test:integration`; `curl -X POST localhost:9090/-/reload`; `git push`; decide on the untracked k6 files.
2. Owner decides: run P7 exercises / P7.6 drills (optionally measure Ollama contention: k6 search during an ingest) or close P7 with open items and move on (P8 needs answer-quality eval).
3. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
