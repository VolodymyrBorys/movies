# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-03 (session 16) · P7.4 closed (consumer, observability, live run); Ollama contention measured

Branch `p7-rag`. Commits: `5ffa8c8` (step 4 consumer), `e4465a0` (step 5 metrics/spans/alerts), `75faf63` (`movies-cli` service name for the producer CLI), `bfa9779` (close P7.4 docs), `faa2885` (k6 contention scenario + results); final docs = this save. Pushed by the owner up to `bfa9779`; `faa2885` and this save not pushed.

### Completed
- Session start: session-15 checkpoint consistent with git (`ac17a3a`).
- P7.4 step 4 (owner approved E1 = A, E2–E5): `QueueConsumer` extracted from `ReviewConsumer` (review tests unchanged), `assertWorkQueueTopology` + `documents.ingest` topology, `document-ingestion.repository.ts`, `document-ingest-handler.ts`, worker wiring (consumer only with Ollama), Gemini stub refusal typed permanent.
- P7.4 step 5: `document_ingest_*` metrics, embed `operation="ingest"`, Qdrant writes as stage `index`, spans `document ingest {delivery,claim,index,retry}`, alerts `DocumentIngestDeadLetterQueueNotEmpty`, `DocumentIngestFailures` + runbooks.
- `SERVICE_NAME=movies-cli` + `npm run ingest:documents`; `migrate` needs nothing (console logging, no `service` field).
- P7.4 step 6 (owner live run): 6 docs v1 indexed (297 chunks), re-run unchanged, `tracing.md` v2 (123 chunks) → v3 (95), Qdrant 95 points / 0 of other versions; avg 2.05 s per document, embed ≈ 98% of it.
- Ollama contention: `load/k6/search-contention.ts` (`npm run k6:contention`; baseline vs contention window, worker `/metrics` probe proves the overlap). Owner run: search p95 42 → 911 ms during ingestion, max 1.1 s, 0 × 504 at 2 req/s. Results: `docs/perf/baseline.md` → P7.4 Ollama contention.
- 6 untracked k6 summaries in `docs/perf/runs/` deleted (owner's permission; results already in docs).

### Decisions
- Owner: E1 = A (shared consumer), E2–E5 as proposed; close P7.4 after the live run.
- Assistant: given-up versions acked (state in `failed_version`) → separate `DocumentIngestFailures` alert; no consumers-missing / backlog alert; deadline 120 s / lease 180 s kept. Why: `docs/progress/rag.md` → Ingestion via queue.
- Assistant: failed overlap control fixed in the loop (`sleep 10` → `sleep 1`), threshold 80% kept (not lowered after seeing the result).
- Assistant recommendation (owner not yet decided): don't bound ingestion embed concurrency now — no 504 at this load; revisit with an HTTP ingest endpoint or larger documents.

### Verification
- Assistant: `npx tsc -p .` 0; vitest excl. `src/routes/**`, `metrics-server.test.ts` → 677/677; handler mutations 7/7, alert mutations 5/5 caught; `promtool check rules` + `test rules` (4 files) SUCCESS; `probe-span-safety` pass; `ingest:documents --dry-run eval/corpus` 6 ok; `npm run k6:typecheck` 0, `k6 inspect` of the contention scenario.
- Owner: live run above (logs, SQL, Qdrant counts, worker `/metrics`); `npm run test:integration` (reported passed, count not recorded); Prometheus reloaded; contention k6 run (threshold `ingest_active{window:contention}` FAIL 72.2% < 80%, all others ok).
- **Not verified:** contention re-run with the fixed loop; contention at higher search rates / larger documents / `/v1/rag/answer`; baseline tail (p99 365 ms without ingestion; hypothesis: Ollama model reload after `keep_alive`); payload index creation; new alerts not seen firing; route tests not re-run; no broker integration test for the document topology; no Grafana panels for ingestion.

### Known issues
- Ollama contention: search latency ×22 at p95 during ingestion, ingestion concurrency unbounded (up to 32 embeds per document, prefetch 2).
- Fencing by lease only (`// LAB:` in the handler); no reconciliation of pending documents after a DLQ'd message (fix: `--force`).
- `documents.version` of the corpus grew (~15) from the `--force` loop; harmless.
- Live collection holds the 5 random-ID points of `scripts/test-qdrant-upsert.ts`.
- Carried over: `minScore` 0.65 hypothesis; golden set not reviewed (`rag.md` #21); movies-list SLO silent in a total outage; **collector config `c806dce` not validated**; P6 open items; `p6-tracing` not merged to `master`; P5 and P7.6 live drills deferred.

### Next steps
1. Owner: `git push` (`faa2885` + this save).
2. Owner decides: run P7 exercises / P7.6 drills / contention re-run (`sleep 1` loop, optionally `-e RATE=5`), or close P7 with open items and move on (P8 needs answer-quality eval).
3. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
