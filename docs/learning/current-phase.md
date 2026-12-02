# Current phase: P7 — RAG in production

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P6 (tracing + logs, closed with open items 2026-12-01): `docs/learning/phases.md` → Phase 6 (list "Open at closure"), `docs/progress/tracing.md`._

## Status (started 2026-12-01; plan approved 2026-12-01)

Already done before the phase became current (block D, 2026-11-22; details `docs/progress/rag.md`):

- [x] Endpoints `POST /v1/knowledge-base/search`, `POST /v1/rag/answer`: Zod (question ≤ 1000 chars, `limit` ≤ 20), request-scoped `AbortSignal` (client disconnect + deadline + shutdown), typed errors → 400/499/502/503/504
- [x] Per-stage metrics (embed, search, generate latency; tokens; skipped generations; retries)
- [x] Prompt-injection hardening of the prompt blocks (structural, D6)
- [x] Synchronous review (D4) → replaced by the async review in P5

Open (phase scope + `rag.md` → Known issues / Not implemented):

- [x] **Retrieval evaluation** (P7.3, 2026-12-02): golden set → expected documents; recall@k, MRR; `minScore` per embedding profile (nomic 0.65) and chunking defaults (800/120/min 100) applied; eval reports in `docs/eval/runs/`
- [ ] **Ingestion via queue** (P5 infrastructure) with idempotent upserts (deterministic point IDs)
- [ ] **Cost controls**: per-request token budget, rate limiting on billable endpoints (#14)
- [x] **RAG stage spans** (carried over from P6) → P7.1 below
- [ ] Alerts / Grafana panels / SLO for `rag_*` (#17)
- [ ] Exercises: chunk size → re-index → re-run eval; Gemini 503 storm → behaviour and alerting; cancellation under load

### Decisions (owner, 2026-12-01)

1. **No Gemini calls in P7** (billable or 503). Everything is done locally; if that had been impossible, the phase would have moved to P8.
2. **Embeddings: Ollama + `nomic-embed-text`** (native install on the host, HTTP API `:11434`, no npm dependency). Gemini is **kept**: a provider switch selects which one is used (P7.2). Gemini stays stubbed by default (`gemini-stub.ts`).
3. **Order:** P7.1 → P7.2 → P7.3 → P7.5 → P7.6 → P7.4.
4. **Answer quality** (faithfulness, LLM-judge) needs an LLM → P8 evals.

Constraint: thresholds (`minScore`) chosen on `nomic` don't transfer to Gemini vectors (different cosine scales); each embedding model gets its own collection — vectors of two models never share one.

### Plan

- [x] **P7.1 RAG stage spans** (2026-12-01; unit tests + span probe green; HTTP route tests and a live trace in Tempo: owner). Code: `src/modules/rag/rag-spans.ts` (`withRagSpan`, `markRagSpanFailure`), `timeStage`, `gemini-generate.ts` (attempt spans), `rag-service.ts`, `knowledge-base-search.service.ts`; test `rag-spans.test.ts`. With the Gemini stub there is no `rag generate` span (the stub returns before `generateWithRetries`); `rag answer` carries `rag.model=stub`. Span per stage in `timeStage` (`rag embed`/`rag search`/`rag generate`), per generation attempt (`rag generate attempt`), pipeline spans `rag answer` / `rag knowledge-base search`. Attributes: counts, stage, outcome, attempt, upstream status — never query, prompt, chunk text. Cancelled = status UNSET (not ERROR). Verify: unit tests with `installTestTracing()`, `scripts/probe-span-safety.ts`.
- [x] **P7.2 Embedding provider switch** (2026-12-01; unit tests green; owner 2026-12-02: `scripts/test-embed.ts` → 768 dims, full `npm test` passed). Owner check: `nomic-embed-text` → 768 dims. Implemented: `src/modules/rag/embedding/{embedding-provider,gemini-embedding.provider,ollama-embedding.provider}.ts`; `EmbeddingService` picks the provider from `EMBEDDING_PROVIDER` (default `ollama`, owner; no RAG config → Gemini stub); owner: `technical_documents_nomic` created in Qdrant, `.env` switched; profiles (model/dims/collection) in one place (`EMBEDDING_PROFILES`); search/upsert/collection setup use `embeddingService.profile`; `GEMINI_API_KEY` required only for `EMBEDDING_PROVIDER=gemini`; Ollama: own 10 s timeout, `truncate: false`, 404/400 non-retryable, 5xx/connection retryable. Original scope: `EmbeddingProvider` interface, implementations `gemini` (current, stubbed by default) and `ollama` (`/api/embed`, `nomic-embed-text`, task prefixes `search_query:`/`search_document:` ↔ `taskType`); config `EMBEDDING_PROVIDER` + `OLLAMA_URL`; collection per model; same timeouts/abort/typed errors as Gemini. Gemini real calls still only via `{ geminiStub: false }` in code. Verify: unit tests (mocked HTTP), owner live run. Check at implementation: `nomic-embed-text` dimension (expected 768) and prefixes.
- [x] **P7.3 Retrieval eval** (closed 2026-12-02). Session 13: miss analysis (5/6 table/bullet dilution hypothesis → 3 golden-set defects fixed; table-aware chunking measured **worse**, kept as opt-in `tableRows`; remaining misses = vocabulary gaps); chunker hygiene (`minChars`, no heading-only chunks); defaults applied: `DEFAULT_CHUNKING` 800/120/100, `EmbeddingProfile.minScore` (nomic 0.65, Gemini 0 unmeasured) used by `KnowledgeBaseSearchService`. Owner runs on golden set `cfa47ce3878b`: baseline hit@5 72.3%, hit@10 83.0%, MRR 0.565. Open, not blocking: owner review of the golden set (`rag.md` #21); HTTP route tests after the `minScore` default (owner). Earlier (`0c5bf60`): chunker (`src/modules/rag/chunking/`), eval core (`src/modules/rag/eval/`), `scripts/rag-eval.ts`, frozen corpus `eval/corpus/` (repo docs at `92b5803`, owner choice) + `eval/golden-set.json` (47 + 10 negatives, labels = evidence quotes); owner runs 400/0, 800/120, 800/120 + heading prefix, 1600/200 → best 800/120 (hit@5 72.3%, MRR 0.562); `minScore` candidate 0.65 (hypothesis). Results/decisions: `rag.md` → Retrieval eval. Open: (a) analyse the 6 questions missed by every config + 10-char chunks; (b) owner reviews/rewrites golden questions (assistant-written → lexical bias); (c) decide `minScore` + chunking defaults → apply in code (approval), close `rag.md` #2/#3. Original scope: Golden set (corpus + ~30–50 questions → expected `documentId`/chunks) in the repo; `scripts/rag-eval.ts`: (a) embed with an on-disk cache keyed by model + text hash (owner, needs Ollama), (b) offline scoring (in-memory cosine) → recall@k, MRR, empty-context rate per `minScore`; reports in `docs/eval/runs/`. Exercise: chunk size → re-index → re-run → choose `minScore` + chunking (`rag.md` #2, #3).
- [ ] **P7.5 Cost controls.** Redis token bucket (own Lua script) on `POST /v1/rag/answer` and review POST → 429 + `Retry-After`; per-request token budget (estimate before the call, `// LAB:` chars/4) + `maxOutputTokens` cap. **Detailed plan proposed 2026-12-02 (session 13), not approved yet:** (1) Lua token bucket (`TIME` inside the script, hash `{tokens, ts}` + `PEXPIRE`, own `SCRIPT LOAD`/`EVALSHA`/`NOSCRIPT` handling), new `src/infrastructure/rate-limiter.ts`; (2) middleware on the two routes: per-client + global bucket checked in one script call → 429 `RATE_LIMITED` + `Retry-After` + `RateLimit-*` via `errorHandler`; (3) optional: global LLM-token bucket charged with the estimate (prompt chars/4 + `maxOutputTokens`) after context build, 422 `TOKEN_BUDGET_EXCEEDED` over a per-request cap, no reconciliation with `usageMetadata` (`// LAB:`); (4) env limits (Zod) + `rate_limit_decisions_total{route,scope,outcome}` pre-created at 0, span attribute, no IP in logs; (5) unit (mocked limiter) + integration on real Redis db 15 (refill, capacity, concurrent atomicity, `NOSCRIPT` reload, TTL) + route tests (owner); (6) k6 over-limit scenario (owner). Already in code: `maxOutputTokens` 2048 / 1024, question ≤ 1000 chars, context ≤ 12 000 chars, ≤ 15 model calls per review job; no auth, no `trust proxy` (`req.ip` = socket). **Owner decisions (2026-12-02, session 14, accepted the recommendations):** D1 Redis down → **fail-closed** 503 `RATE_LIMIT_UNAVAILABLE` on these two routes (changes Redis's "cache only" role for them; readiness still independent; `CLAUDE.md` Redis section to update when wired); D2 client key = **IP** (`// LAB:`; P10 proxy needs `trust proxy`); D3 review: limit **every POST**; D4 step 3 (token budget) **deferred**, decide after steps 1–2. **Step 1 done (2026-12-02):** `src/infrastructure/rate-limiter.ts` — `RateLimiter.consume(checks)` (all-or-nothing over several buckets, `TIME` in Lua, `EVALSHA` + `NOSCRIPT` → `SCRIPT LOAD` once, key TTL = time to full + 1 s, `rateLimitKey(route, scope)` with a `{route}` hash tag); unit tests `rate-limiter.test.ts` (encoding, NOSCRIPT, validation, reply parsing); integration `rate-limiter.int.test.ts` (burst/deny, refill + cap, cost > 1, all-or-nothing, 50 concurrent → exactly capacity, TTL, no write on denial) — **not run yet (owner)**; script logic also exercised in `luajit` with a fake `redis.call` (assistant, scratchpad, not in the repo); owner: `npm run test:integration` passed (2026-12-02). **Steps 2 + 4 done (2026-12-02, code + unit tests):** `rateLimit(route)` (`src/utils/rate-limit.ts`) after validation on `POST /v1/rag/answer` (`rag_answer`) and `POST /v1/movies/:id/review` (`movie_review`): buckets `rl:{route}:ip:<req.ip>` + `rl:{route}:global`; allowed → `RateLimit-Limit`/`RateLimit-Remaining` (client bucket only); 429 `RATE_LIMITED` + `Retry-After` (ceil s, ≥ 1); limiter error → 503 `RATE_LIMIT_UNAVAILABLE` (fail-closed). Config `src/config/rate-limit.ts`: `RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN` (10), `RATE_LIMIT_RAG_ANSWER_GLOBAL_PER_MIN` (60), `RATE_LIMIT_REVIEW_PER_IP_PER_MIN` (20, keep ≥ 10 for the review integration test), `RATE_LIMIT_REVIEW_GLOBAL_PER_MIN` (120); per-minute value = burst, refill = value/60 per s. Metric `rate_limit_decisions_total{route,outcome=allowed|limited_client|limited_global|error}` pre-created at 0; span attribute `rate_limit.outcome`; no IP in logs/labels. Tests: `rate-limit.test.ts` (mutation-checked), `config/rate-limit.test.ts`, route tests `rag.test.ts` (+5) / `movie-review.test.ts` (+2) with a fake `REDIS.client.sendCommand` — **route tests and integration re-run: owner**. Open: `.env.example` (4 vars, owner); `CLAUDE.md` Redis section (role change, proposed); step 3 (D4); step 6 k6. No schema change, no new dependency; new env vars → `.env.example` (owner).
- [ ] **P7.6 Faults, alerts, SLO.** Fault-injecting fake generator for answers (latency, 503 probability/storm); `rag_*` alert rules + promtool tests, Grafana panels, SLO; exercises 503 storm and cancellation under load (k6, owner).
- [ ] **P7.4 Ingestion via queue** (likely a migration → schema proposal first). `document.ingest.requested` via `message_outbox` → worker → chunk → embed → upsert with deterministic point IDs (uuid v5 of `documentId:chunkIndex`).

**Next task:** owner runs `npm test` (route tests) + `npm run test:integration` (review POSTs now go through the real limiter); then P7.5 step 6 — k6 over-limit scenario (expected 429 share, p99 unchanged), and decide D4 (token budget) → close P7.5.

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-01)

### Phase 7 — RAG in production

**Why.** The RAG core exists and is unit-tested; what is missing is everything that makes it operable: an API, deadlines, typed errors, metrics, and a way to know if answers are good. Open issues are listed in `docs/progress/rag.md`.

**Prerequisites.** P0, P1 (P6 recommended).

**Scope.**

- ✅ (2026-11-22) `POST /v1/knowledge-base/search` and `POST /v1/rag/answer`: Zod validation (max question length), request-scoped `AbortSignal` tied to client disconnect + overall deadline + shutdown, typed errors → 400/499/502/503/504.
- ◐ Per-stage metrics (embed, search, generate latency; tokens; skipped generations; retries) — done 2026-11-22; spans in P6.
- **Retrieval evaluation**: golden set of questions → expected documents; recall@k, MRR; use it to choose `minScore` and chunking parameters.
- ✅ (2026-11-22, D6) Prompt-injection hardening of the prompt blocks (delimiter neutralization for `<context>`/`<question>`/`<movie>`, single-line headers), documented threat model. Structural only; random boundaries and an injection eval set → P8.
- Ingestion via queue (P5) with idempotent upserts (deterministic point IDs).
- Cost controls: per-request token budget, rate limiting.
- ✅ (2026-11-22, D4) Synchronous `POST /v1/movies/:id/review` (Gemini): measure latency, timeouts, 503 behavior — the evidence that motivates the async version in P5 (owner decision, 2026-11-19). Without live Gemini runs (owner, 2026-11-22) the evidence is the design (30 s deadline vs. retries/backoff, 503 mapping) plus mocked tests, not measurements.

**Exercises.** Change chunk size → re-index → re-run eval; Gemini 503 storm → behavior and alerting; cancellation under load.

**Expected outcomes.** RAG endpoints with SLOs and an eval report that justifies parameter choices.

**Verification.** Unit + HTTP tests (mocked Gemini/Qdrant), opt-in integration run against real services (billable → approval), eval score tracked over time.
