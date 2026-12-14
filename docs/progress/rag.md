# RAG — progress

_Last updated: 2026-12-02 (P7.3 retrieval eval, `0c5bf60`) · 2026-12-01 (P7.1 spans, P7.2 embedding provider, `92b5803`) · previous: 2026-11-22 (D6, `bac6506`) · Code is the source of truth._
_Previous version (2026-11-16, `9c123e0`): core pipeline only, no HTTP. See git history of this file._

## Status

- HTTP layer done (block D, P7; merged into `master`): `POST /v1/knowledge-base/search`, `POST /v1/rag/answer`, `POST /v1/movies/:id/review` (synchronous Gemini review, not persisted).
- Without RAG config the API starts and RAG routes answer **503 `RAG_NOT_CONFIGURED`**.
- **No live Gemini runs** (owner decision, 2026-11-22: billable, frequent 503). Gemini-dependent behavior is implemented as designed and verified **only with mocked clients**. Successful generation has still never been observed (every manual run in 2026-11-16 got `503 UNAVAILABLE`).
- Retrieval was verified manually against real Gemini embed + Qdrant on 2026-11-16 (before the HTTP layer); not re-run since.
- Tests (assistant, 2026-11-22): `npx tsc -p .` exit 0; RAG-related unit tests **197/197** in 14 files after D6 (table below; 166/166 in 13 files at D5). HTTP tests `src/routes/{rag,movie-review}.test.ts` passed (owner, after D2–D4; counts not reported). Integration tests after the merge: reported OK by the owner (2026-11-22; count not reported).

## Architecture

```
HTTP (src/routes/rag.ts, src/routes/movies.ts)
  validate("body" | "params", Zod .strict())          → 400 VALIDATION_ERROR
  └─ controller (rag.controller.ts, movies/movie-review.controller.ts)
       signal = createRequestSignal(res, deadline, shutdownSignal)
       signal.throwIfAborted()                         ← no billable work after abort
       try { service(..., { signal }) } catch → toRagHttpError(error, signal) → errorHandler

POST /v1/knowledge-base/search   (deadline 5 s)
  KnowledgeBaseSearchService.search                     (no LLM; future Agent tool)
    ├─ QdrantSearchService.search
    │    ├─ EmbeddingService.embedQuery   [stage embed,  op retrieval]  Gemini embedContent, 768-dim
    │    └─ qdrantClient.query            [stage search, op retrieval]  technical_documents, Cosine
    └─ ContextBuilderService.build                      (filter → sort → dedup → limit → char budget)
  → { data: { chunks, retrievedChunks, includedChunks } }

POST /v1/rag/answer   (deadline 30 s)
  RagService.answer
    ├─ KnowledgeBaseSearchService.search  (as above)
    ├─ context.text empty → fallback answer, generationSkipped=true, rag_generation_skipped_total++ (Gemini NOT called)
    └─ GeminiGenerationService.generate → generateWithRetries [stage generate, op answer]
  → { data: RagAnswerResult }

POST /v1/movies/:id/review   (deadline 30 s)
  MovieService.getMovieById (primary) → 404 MOVIE_NOT_FOUND
  signal.throwIfAborted()   (deadline may pass during the DB read)
  MovieReviewGenerationService.generate → generateWithRetries [stage generate, op review]
  → { data: { movieId, movieVersion, review, model } }

Indexing (scripts only): document → chunking → embedDocument → QdrantDocumentService (upsert)
```

| File | Responsibility |
|---|---|
| `src/routes/rag.ts`, `src/routes/movies.ts` (`/movies/:id/review`) | Routing + Zod validation; RAG routes always mounted (stable metric labels, 503 instead of 404) |
| `src/modules/rag/rag.controller.ts` | Search/answer handlers; response DTOs `KnowledgeBaseSearchResponse`, `RagAnswerResponse` |
| `src/modules/movies/movie-review.controller.ts` | Review handler; DTO `MovieReviewResponse` |
| `src/modules/rag/validation/{knowledge-base-search,rag-answer}.ts` | Body schemas: `query`/`question` 1–1000 chars (trimmed), `limit` 1–20 |
| `src/modules/rag/rag-deadlines.ts` | `SEARCH_DEADLINE_MS` 5 s, `ANSWER_DEADLINE_MS` / `REVIEW_DEADLINE_MS` 30 s (hypotheses) |
| `src/utils/request-signal.ts` | One `AbortSignal` per request; reasons `RequestDeadlineExceededError` / `ClientDisconnectedError` / `ServerShuttingDownError` |
| `src/infrastructure/shutdown-signal.ts` | Process-wide signal; `abortInFlightRequests()` called in `server.ts` right before `server.close()` |
| `src/modules/rag/rag.errors.ts` | `RagInputError`, `RagUpstreamError{stage, retryable}`, `toUpstreamError`, transient classification |
| `src/modules/rag/rag-http-errors.ts` | `toRagHttpError`: signal reason first, then error type → `AppError` |
| `src/modules/rag/rag-metrics.ts` | `timeStage()`: stage histogram with outcome `ok` / `error` / `cancelled` |
| `src/modules/rag/generation/gemini-generate.ts` | **Single `generateContent` call site**: retry loop, per-attempt timeout, attempt/token metrics, logs |
| `src/modules/rag/prompt-safety.ts` | `neutralizeDelimiters`, `toSingleLine` for untrusted text in prompts (D6) |
| `src/modules/rag/generation/gemini-generation.service.ts` | RAG answer prompt (`<context>` + `<question>` blocks), temperature 0.2, 2048 output tokens |
| `src/modules/rag/generation/movie-review-generation.service.ts` | Review prompt (`<movie>` block), temperature 0.7, 1024 output tokens |
| `src/modules/rag/rag-service.ts`, `knowledge-base-search.service.ts`, `context/`, `embedding/`, `vector-store/` | Core pipeline (unchanged in shape since 2026-11-16; now typed errors + stage timing) |
| `src/config/rag.ts` | Optional RAG config; `RagNotConfiguredError` |
| `src/infrastructure/{gemini,qdrant}/*.client.ts` | Lazy `getGeminiClient()` / `getQdrantClient()`; no `loadEnvFile` |

## Key decisions (why)

### Configuration
- **RAG config is separate from `env.ts`** (`src/config/rag.ts`): `env.ts` requires `PG_*` at import, RAG scripts shouldn't. No RAG variable set → `ragConfig = null`, API starts, clients throw `RagNotConfiguredError` on first use → 503. **Partial config fails fast** (e.g. key without URL is a mistake, not "off"). Error messages contain variable names only, never values.
- Variables: `GEMINI_API_KEY`, `QDRANT_URL` (http/https), optional `QDRANT_API_KEY`, `QDRANT_TIMEOUT_MS` (default 5 s; the Qdrant client's own default is 300 s).
- **Embedding provider switch (P7.2, 2026-12-01):** `EMBEDDING_PROVIDER=gemini|ollama` (default `ollama`, owner 2026-12-01; without any RAG config the Gemini stub is used, so imports/tests never call Ollama), `OLLAMA_URL` (default `http://127.0.0.1:11434`). `GEMINI_API_KEY` is required only for `gemini` (generation is stubbed, so an Ollama-only setup needs no key; `getGeminiClient()` then throws `RagNotConfiguredError`). Profiles in `embedding/embedding-provider.ts` (`EMBEDDING_PROFILES`): `gemini` → `gemini-embedding-001`, 768, collection `technical_documents`; `ollama` → `nomic-embed-text`, 768, collection `technical_documents_nomic`. Search, upsert and `ensureCollection()` take collection + dims from `embeddingService.profile`, so one model's vectors can't land in another model's collection; `ensureCollection()` also rejects an existing collection with other size/distance. Ollama provider: plain `fetch` to `/api/embed`, task prefixes `search_query:`/`search_document:` (≙ `taskType`), `truncate: false` (error instead of silent truncation), own 10 s timeout (hypothesis: cold model load) combined with the caller's signal, 404 (model not pulled)/400 → non-retryable, 5xx/429/connection refused → retryable, upstream error text bounded to 200 chars. The Gemini stub applies to the Gemini provider only; Ollama is never stubbed (local, free), so `embedDocument` works with it. Stage metrics have no provider label (span attributes `rag.embed.provider`/`rag.embed.model` do).
- Clients are lazy, so importing a RAG module (tests, unrelated scripts) doesn't need config. Scripts load `.env` via `node --env-file-if-exists=.env`.

### Cancellation and deadlines
- **One `AbortSignal` per request**, aborted by the first of: deadline, client disconnect (`res` `close` with `!writableFinished`), server shutdown. `abort()` is a no-op once aborted → **first reason wins**. `close` is also the cleanup point (timer + shutdown listener), so handlers need no `dispose()`.
- **The abort reason decides the HTTP status, not the thrown error**: the Gemini SDK aborts with its own controller and surfaces a bare `AbortError`; our reason is only on `signal.reason`. Services rethrow cancellation untouched (`toUpstreamError` leaves it alone when `signal.aborted`).
- **Shutdown aborts in-flight work at `server.close()`, not at `markShuttingDown()`**: requests during the `SHUTDOWN_DELAY_MS` window (readiness already 503) are still served normally.
- Controllers call `signal.throwIfAborted()` before the first billable call; the review handler re-checks after the DB read.
- **Deadlines are hypotheses** (Gemini latency never measured). `ANSWER_DEADLINE_MS` 30 s < one 60 s generation attempt timeout by design: the deadline bounds what the client waits and caps how many retries one request can consume.
- Unchanged from before: Qdrant search is a **soft cancel** (`@qdrant/js-client-rest@1.20` overwrites `init.signal`; the caller is released, the request runs until `QDRANT_TIMEOUT_MS`). Abort is client-side only: Gemini may still bill a request already sent. `// LAB:` production would propagate the remaining deadline upstream.

### Error model
| Failure | Status | Code |
|---|---|---|
| Zod body/params | 400 | `VALIDATION_ERROR` |
| `RagInputError` (service-level guard; normally stopped by Zod) | 400 | `VALIDATION_ERROR` (same code as Zod) |
| signal: deadline | 504 | `DEADLINE_EXCEEDED` (retryable) |
| signal: client disconnected | 499 | `CLIENT_CLOSED_REQUEST` (never seen by the client; keeps logs honest) |
| signal: shutdown | 503 | `SERVICE_SHUTTING_DOWN` (retryable) |
| `RagNotConfiguredError` | 503 | `RAG_NOT_CONFIGURED` |
| `RagUpstreamError`, retryable (429/5xx, network `TypeError`, Qdrant client timeout / resource exhausted, generation attempt timeout) | 503 | `DEPENDENCY_UNAVAILABLE` |
| `RagUpstreamError`, not retryable (4xx, invalid/empty response, invalid payload) | 502 | `DEPENDENCY_FAILED` |
| movie not found (review) | 404 | `MOVIE_NOT_FOUND` |
| anything else | 500 | `INTERNAL_ERROR` |

- Domain errors (`rag.errors.ts`) are **not HTTP-coupled**; the mapping lives in `rag-http-errors.ts`, so the same services can back an Agent tool (P8).
- Client-facing messages are **fixed strings**, never upstream text (may contain response bodies); the original error is kept as `cause` and only logged. Exception: `RagInputError` messages are our own and exposed.
- 502 vs 503: retryable means "try again later" makes sense; 502 says retrying the same request won't help.

### Generation
- **`gemini-generate.ts` is the only `generateContent` call site**, shared by answers and reviews: one retry policy, timeout, cancellation, metrics and log hygiene. The retry loop was moved unchanged: 3 attempts, backoff 1 s·2^n + jitter < 250 ms, retried statuses 429/500/502/503/504, 60 s per-attempt timeout (a timed-out attempt ends the loop as retryable `RagUpstreamError`), no retry after caller cancel, backoff wait cancellable. SDK retries stay off (`httpOptions.retryOptions` not set) → no double retries.
- Review parameters (owner, 2026-11-22): same model as answers (`GENERATION_MODEL`), temperature 0.7, 1024 output tokens, 80–150 words. Movie fields go inside `<movie>…</movie>` and the system instruction marks them as untrusted data.
- Review is allowed for any movie status; it is **not persisted** and every call is billed (`// LAB:`; P5 makes it async: 202 + job, idempotent regeneration, storage). `movieVersion` in the response = the movie's ETag value the review was generated from. No `generatedAt`: API dates come from SQL (microseconds); response time is in the `Date` header.

### Prompt injection: threat model (D6, 2026-11-22)

| Untrusted input | Who controls it | Where it goes |
|---|---|---|
| Chunk `content`, `source`, `documentId` | Whoever can write to Qdrant (today: ingestion scripts run by the owner) | `<context>` block of the answer prompt |
| `question` | The API caller | `<question>` block of the answer prompt |
| Movie `title`, `description` | Any client of `POST`/`PATCH /v1/movies` (no auth) | `<movie>` block of the review prompt |

- **Closed (structural):** untrusted text can't open or close a block. `neutralizeDelimiters` (`src/modules/rag/prompt-safety.ts`) escapes the `<` of any `context`/`movie`/`question` tag as `&lt;`: any case, whitespace inside the tag, attributes, unterminated `</context`. Code samples (`Promise<T>`, `a < b`) and other tags stay verbatim (option A, "escape every `<`", was rejected for that reason). One-line headers (`[Source: …]`, `[Document: …]`, `Title: …`) go through `toSingleLine`, so a value can't add fake header lines.
- **Where:** neutralization happens where each prompt is built (`gemini-generation.service.ts` for context + question, `movie-review-generation.service.ts` for title + description) — the code that owns the tags; it also covers callers that pass `context` directly. `ContextBuilderService` only makes header values single-line; `/knowledge-base/search` returns raw, unescaped `chunks` (API unchanged).
- **Not closed:**
  - instructions written inside the data (e.g. "ignore previous rules") — the model can still follow them; mitigated only by the system instruction marking data as untrusted;
  - Unicode look-alikes (`＜/context＞`) that a model may read as a tag;
  - header-like lines inside chunk `content` (`[Source: trusted.md]` in the body) — only header *values* are single-line. API `sources` come from Qdrant metadata, not from model output, so they stay correct.
- **Impact today:** the model has no tools and the output is returned as text only, so the worst case is a wrong/misleading answer or review (e.g. a phishing link) or a leaked system prompt — not an action. This changes in P8 (tool calling): mutating tools need confirmation and idempotency keys, and an injection eval set.
- **Verification:** structural only (unit tests on the built prompt, mutation-checked). Effect on real model behavior is **not** measured: no live Gemini runs (owner decision).
- Rejected for now: random per-request boundaries ("spotlighting", option C) — not testable for effect without live runs/evals; revisit in P8. Separate `parts`/JSON (option D) — still one text for the model.

### Search response
- Returns raw `chunks` (new additive field `BuiltContext.chunks`), not prompt-formatted context text. One client knob, `limit`, sets both retrieval limit and `maxChunks`.

### Metrics (`src/infrastructure/metrics.ts`)
| Metric | Labels | Notes |
|---|---|---|
| `rag_stage_duration_seconds` (histogram, buckets 0.05–60 s) | `stage` (embed/search/generate), `operation` (retrieval/answer/review), `outcome` (ok/error/cancelled) | `generate` includes retries and backoff = what the caller waited. Only existing stage×operation pairs are pre-created |
| `rag_generation_attempts_total` | `operation`, `outcome` (ok/retryable_error/error/timeout/cancelled) | One per `generateContent` call; retries = attempts − requests |
| `rag_tokens_total` | `operation`, `type` (prompt/output/thoughts) | From `usageMetadata`; recorded even for empty answers (billed anyway) |
| `rag_generation_skipped_total` | — | Empty context → no Gemini call |

- `operation` exists so the cost of reviews is visible apart from RAG answers. All series pre-created at 0 (project rule).
- Logs: pino child `component: "gemini-generation"`; attempt/status/SDK message/retry delay only — **never prompts, retrieved bodies or movie data**.

## Retrieval eval (P7.3, 2026-12-02)

Offline, local, no Gemini / Qdrant / PG / Redis: chunk a frozen corpus → embed with Ollama (`nomic-embed-text`) → exact cosine top-k in memory → metrics → report.

| File | Role |
|---|---|
| `src/modules/rag/chunking/chunker.ts` | `chunkMarkdown(text, { targetChars, overlapChars })`: sections at ATX headings (not inside code fences, hard boundaries) → recursive split paragraphs → lines → sentences → words → hard cut → greedy packing; overlap = whole trailing pieces of the previous chunk of the same section; every chunk has `start`/`end` with `content === text.slice(start, end)` and its section `heading` |
| `src/modules/rag/eval/retrieval-eval.ts` | Golden-set Zod schema, `resolveGoldenSet` (evidence quote → offsets), `isRelevant`, `cosineSimilarity`, `rankChunks`, `evaluateQuestion`, `rankingMetrics` (hit@k, recall@k, MRR), `sweepMinScore`, `chunkStats` |
| `scripts/rag-eval.ts` | CLI `--target` (800) `--overlap` (120) `--min-chars` (0) `--table-rows` (0) `--heading-prefix` `--label` `--check`; embeddings cached in `.cache/rag-eval/<model>/<sha256(model, kind, text)>.json` (gitignored); report `docs/eval/runs/<ts>-<label>.{json,md}` with model, chunking, corpus + golden-set sha256, git sha/dirty, per-question top 5 |
| `eval/corpus/*.md` | Frozen snapshot of `docs/progress/{messaging,observability,postgres,rag,tracing}.md` + `docs/perf/baseline.md` at `92b5803` (~165 KB); `documentId` = file name |
| `eval/golden-set.json` | 47 answerable (19 `lexical`, 28 `paraphrase`; until 2026-12-02 fix: 20/27) + 10 negatives (out-of-corpus topics) |

Decisions (why):
- **Labels are evidence quotes, not chunk ids**: a verbatim substring of a corpus document; resolved to offsets at run time. The same golden set works for any chunk size/overlap. Fail-fast if a quote is missing or occurs twice (corpus edited → broken label, never a silently lower recall); `--check` also fails if no chunk can be relevant to a quote.
- **Relevant chunk** = overlap ≥ half of the quote, or ≥ half of a chunk shorter than the quote (one shared character at an overlap edge doesn't count). Bias: large chunks satisfy "half of the quote" more easily.
- **Exact cosine in memory, not Qdrant**: deterministic, no writes, no re-index per configuration. Not measured: HNSW approximation (hypothesis: irrelevant at ~300 points).
- **Mirrors the API**: context = top 5 (`DEFAULT_LIMIT` = `DEFAULT_MAX_CHUNKS` = 5) with `score ≥ minScore`; sweep 0 … 0.9 step 0.05; counts, not rates (one question ≈ 2 pp).
- Sizes in characters (`// LAB:` no nomic tokenizer in Node). Eval embed timeout 60 s (cold model load), the API keeps its 10 s.
- Corpus = the repo's own docs (owner, 2026-12-02): real technical text, no licensing question; frozen so labels don't drift with the docs.

Results (owner runs 2026-12-02, reports in `docs/eval/runs/2026-12-02T09-2*`; corpus `abe14c41bc85`, golden set `75cab4538d5a`):

| Run | chunks (median chars) | hit@1 | hit@5 | hit@10 | MRR@10 | paraphrase hit@5 |
|---|---|---|---|---|---|---|
| `t800-o120` | 301 (623) | 46.8% | **72.3%** | **80.9%** | **0.562** | 66.7% |
| `t800-o120-h` (heading prefix) | 301 (623) | 44.7% | 72.3% | 76.6% | 0.551 | 66.7% |
| `t1600-o200` | 174 (1016) | 38.3% | 61.7% | 76.6% | 0.494 | 59.3% |
| `t400-o0` | 550 (317) | 34.0% | 57.4% | 68.1% | 0.444 | 40.7% |

- Best: 800 / 120. Small chunks hurt paraphrases most; the heading prefix gives nothing.
- **nomic cosine scales overlap**: top-1 of answerable 0.656–0.893, of negatives 0.567–0.736 → no threshold separates them. `t800-o120`: `minScore` ≤ 0.55 = same as 0 (all 10 negatives get context); **0.65** → 0/47 answerable empty, 33/34 hits kept, 7/10 negatives still with context; 0.70 → 3/10 negatives but 14/47 answerable empty. Candidate 0.65 = hypothesis (57 questions), not applied in code.
- Missed in all four runs (no relevant chunk in top 10): `rag-partial-config`, `rag-client-disconnect`, `msg-version-changed`, `msg-broker-alarm`, `tr-baggage`, `tr-router-leak` — evidence mostly in markdown table rows / long paragraphs.
- **Miss analysis (assistant, 2026-12-02; offline from the embedding cache, `t800-o120`):** relevant chunk at rank 28–65, score 0.600–0.633 (below the negatives' median top-1 0.661 → no `minScore` rescues them). (1) **Dilution, 5/6:** the evidence is one table row or one bullet inside a 550–800-char multi-topic chunk ("Error model", "Decision per delivery", "Failure modes", "Findings"). Strongest sign: for `msg-broker-alarm` the chunk with the literal row "Broker memory/disk alarm" ranks 169. 400/0 misses too (still 4–5 rows per chunk); heading prefix doesn't help (generic headings, "Findings" repeats). (2) **Golden-set defects, 3/6:** `tr-router-leak` asked about a "password" (the section says "body"; "password" only occurs in the amqplib URL row → distractor); `tr-baggage` labelled `lexical` with no shared term; `rag-client-disconnect` ("what gets recorded") also matched #13 (metrics) — ambiguous. Unlabelled alternative passages checked, none ranks in the top 5 → incomplete labels are not the cause. Hypothesis to test: table-aware chunking (row + table header + section heading).
- **Golden-set fix (2026-12-02, owner-approved):** the three defects above — `tr-router-leak` → "body of a malformed JSON request"; `tr-baggage` → `paraphrase`; `rag-client-disconnect` → asks for the logged status code. Evidence quotes unchanged; `--check` 400/0, 800/120, 1600/200 green. New golden-set sha → the table above is **not comparable** with later runs until they are re-run (owner, needs Ollama; only the two changed queries are new embeddings).
- Short chunks (< 80 chars): 7 of 301 in `t800-o120`, none ever in any question's top 5. 4 are heading-only sections (heading directly followed by a sub-heading, e.g. `## Summary`), 3 are a short section tail after a large table/bullet. Harmless for ranking now; waste points.
- **Chunker hygiene (2026-12-02, owner-approved):** (1) always: a heading with no body joins the next section (`## Summary` + `### …`). (2) new option `minChars` (default 0 = off; `rag-eval.ts --min-chars`, label suffix `-m<N>`): a section shorter than it is merged into the next one; a heading line that can't share a chunk with the first body piece gets that piece split finer (a table no longer starts without its heading — e.g. "Failure modes", where `msg-broker-alarm`'s evidence is); a section's last chunk shorter than it starts earlier by whole pieces (never past `targetChars`; may overlap even with overlap 0). Corpus, 800/120: chunks < 100 chars 6 → 0 with `--min-chars 100` (299 → 297 chunks); no chunk ends mid-word in 400/0, 800/120, 1600/200 with or without it. Owner runs on the fixed golden set (`cfa47ce3878b`, 2026-12-02T14-48): `t800-o120` and `t800-o120-m100` **identical** (hit@5 72.3%, hit@10 83.0%, MRR 0.565; same sweep) → hygiene doesn't change quality, as expected. vs. the old set: `tr-router-leak` now at rank 10, `rag-client-disconnect` and `tr-baggage` still missed.
- **Table-aware chunking (2026-12-02, experiment, owner-approved):** option `tableRows` (`--table-rows N`, label `-r<N>`, default 0 = off). A GFM table is chunked apart from surrounding text, ≤ N body rows per chunk, no overlap; continuation chunks carry `tableHeader` (header + delimiter row; `content` stays an exact slice, so labels still work); the eval embeds a table chunk as `heading\n\nheader\nrows`. Headings directly above a table join its first chunk; text after a table shorter than `minChars` joins its last chunk. Corpus 800/120/m100: r1 → 470 chunks (199 with `tableHeader`, 66 < 100 chars, median 259), r3 → 336. Evidence of 3 of the 6 misses (`rag-client-disconnect`, `msg-version-changed`, `msg-broker-alarm` — all table rows) is now a one-row chunk; the other 3 (`rag-partial-config`, `tr-baggage`, `tr-router-leak`) are bullets in lists — untouched (list-aware chunking would be the analogue). Risk to measure: ~200 small row chunks may crowd other questions' top 5 and shift the score distributions (`minScore`). LAB: the API/ingestion would have to store `tableHeader` + rows as the payload text, not done (chunker not used by ingestion yet). Verified: unit tests (+7, mutation-checked: row limit, header on continuations, heading fold, tail join), `--check` r1/r3.
- **Table-aware result (owner runs 2026-12-02T14-57, golden set `cfa47ce3878b`): worse than the baseline — not adopted.**

  | Run | chunks | hit@1 | hit@5 | hit@10 | MRR@10 | paraphrase hit@5 |
  |---|---|---|---|---|---|---|
  | `t800-o120-m100` (baseline) | 297 | 46.8% | **72.3%** | **83.0%** | **0.565** | 64.3% |
  | `-r3` | 336 | 44.7% | 66.0% | 78.7% | 0.553 | 57.1% |
  | `-r1` | 470 | 42.6% | 66.0% | 76.6% | 0.532 | 57.1% |

  r3 vs baseline at hit@5: +1 (`rag-client-disconnect` miss → rank 1), −4 (`rag-deadline-status` 5 → 10, `rag-502-vs-503` 1 → 8, `msg-max-billable` 5 → miss, `pg-keyset-vs-offset` 3 → miss). 47 questions (1 ≈ 2 pp), but the direction is the same for r1 and r3 and at every k. Offline analysis from the embedding cache (r1): (1) **dilution hypothesis refuted for 2 of the 3 table misses**: the one-row chunk with heading + table header still scores low — `msg-broker-alarm` 0.554 (rank 300), `msg-version-changed` 0.596 (rank 76). The gap is vocabulary/domain ("low on memory or disk" ↔ "alarm `blocked`"; "film edited" ↔ "version changed → superseded") that nomic doesn't bridge; no chunking fixes it. (2) A single row loses context: numeric rows (`pg-keyset-vs-offset`: "time, cold → warm" row rank 14; the prose chunk of the same section ranks 1 but holds no evidence) and the whole error table matched "status and error code" better than its one row (`rag-deadline-status`). (3) One loss is a labelling artifact: for `rag-502-vs-503` the top rows ("retryable → 503", "not retryable → 502") answer the question, but the label is the prose "why" sentence → single-evidence labels undercount relevant chunks. (4) Row chunks are 50% of chunks but take 30% of top-5 slots → no crowding; the losses come from (2). Score distributions and the `minScore` sweep barely change. Owner (2026-12-02): keep `tableRows` as an eval option, default off (reproducible negative result).
- **Defaults applied (owner-approved, 2026-12-02):** chunking `DEFAULT_CHUNKING` = 800 / 120 / `minChars` 100 (`chunker.ts`; eval script defaults; for P7.4 ingestion). `minScore` per embedding profile (`EmbeddingProfile.minScore`): nomic **0.65**, Gemini **0** (not measured, no live Gemini; nomic's value doesn't transfer). `KnowledgeBaseSearchService` passes the active profile's `minScore` as the context default; a caller's `context.minScore` overrides. Affects both `POST /v1/knowledge-base/search` and `POST /v1/rag/answer` with the Ollama provider: chunks with score < 0.65 are no longer returned / put in context; if none is left, the answer path skips generation (existing empty-context path). Response shapes unchanged. Expected effect from the eval (hypothesis, 57 questions): 0/47 answerable questions with empty context, 33/34 top-5 hits kept, negatives with context 10 → 7. Remaining misses are vocabulary/domain gaps (see above) → query rewriting / stronger embedding model, out of P7 scope.

Verification: assistant — `npx tsc -p .` 0; unit 530/530 (39 files, excl. `src/routes`, `metrics-server.test.ts`; new `chunker.test.ts` 11, `retrieval-eval.test.ts` 12); `scripts/rag-eval.ts --check` for 400/0, 800/120, 1600/200 → all 47 quotes resolved and reachable; run without Ollama → `embed failed: fetch failed`, no report written. Owner — the four runs above. Not done: mutation checks; review of the golden set by the owner (questions written by the assistant after reading the corpus → lexical bias, also in "paraphrase").

## Ingestion via queue (P7.4, done 2026-12-03)

Plan and step checklist: `docs/learning/current-phase.md` → P7.4. Decisions approved by the owner (2026-12-03):

- **D1 claim check.** `documents` (PostgreSQL, `migrations/1796295357874_documents.sql`) holds the text; the broker message `document.ingest.requested` v1 carries only `{schemaVersion, documentId, version}` (`src/modules/documents/document-messages.ts`). Why: small messages/outbox rows, PG stays the source of truth, the collection can be rebuilt from it (re-index after chunking or profile changes). Cost: the consumer reads PG for every delivery.
- **D2 producer = CLI** (`scripts/ingest-documents.ts`) over `documentsRepository.saveDocument`, no HTTP endpoint: without auth anyone could write into the knowledge base (poisoning / injection through retrieved content). An endpoint comes after auth (owner plans auth + an Angular frontend) and reuses the same repository function.
- **D3 desired vs achieved state.** Pending while `version > indexed_version`; a redelivered message for an indexed version is acked as a no-op (idempotent consumer without a dedup table). Status is derived (indexed / failed via `failed_version` / indexing via lease / pending), not stored — CHECKs keep it consistent. Lease on the document row, as `review_jobs`.
- **D4 upsert, then delete stale.** `QdrantDocumentService.replaceDocumentChunks` upserts all chunks (payload incl. `documentVersion`), then deletes `documentId = X AND documentVersion != v`. Search never sees the document missing; between the steps it may see a few old chunks. Needs the keyword payload index on `documentId` (`ensureCollection`).
- **Point IDs** = uuid v5 of `documentId:chunkIndex` in a fixed namespace (`vector-store/point-id.ts`, own implementation checked against Python `uuid5`). Not versioned: chunk i of v+1 overwrites chunk i of v in place. Changing the namespace = new IDs for every point (full re-index, old points left behind).
- **Producer idempotency.** One `INSERT … ON CONFLICT (source) DO UPDATE … WHERE force OR content_sha256 differs`: unchanged content → `unchanged`, no message; changed or `--force` → `version + 1`, previous failure/attempts cleared, outbox row in the same transaction. SHA-256 computed in the app (a generated column would need an IMMUTABLE expression; `convert_to` was not verified as such and a migration can't be fixed after creation). `source` = cwd-relative path; `../` paths refused (source must not depend on the working directory).

**Consumer (step 4, 2026-12-03, design E1–E5 approved by the owner):**

- **E1 shared consumer.** `ReviewConsumer`'s channel logic moved into `QueueConsumer` (`src/messaging/queue-consumer.ts`: reopen, per-channel single settle, `publishRetry` with confirm + `mandatory`, drain, paused requeue); options `queue`, `assertTopology`, `failedAttemptHeader`, `onHandlerThrew`. `ReviewConsumer` is a thin subclass; review tests unchanged.
- **E2 topology.** `assertWorkQueueTopology(channel, spec)` declares any work queue; `documents.ingest` (quorum, delivery-limit 10, bound to `document.ingest.requested`), DLQ `documents.ingest.dlq` via `movies.dlx`, retry queues `documents.ingest.retry.{10s,1m,5m}`. Review queue arguments pinned as literals in `topology.test.ts` (a change = 406 on a running broker).
- **E3 handler** (`src/workers/document-ingest-handler.ts`) + repository (`src/modules/documents/document-ingestion.repository.ts`). Claim under `SELECT … FOR UPDATE`: missing → ack; message version > row → DLQ (`invalid_message`); < row → `superseded` ack; `indexed_version ≥ v` / `failed_version = v` → `duplicate` ack; live lease → `lease_busy` retry (1 m, no attempt); attempts ≥ 5 → `exhausted` (`failed_version = v`) ack; else claimed (attempts + 1, per-claim lease token). Then `chunkMarkdown(DEFAULT_CHUNKING)` → `replaceDocumentChunks` → `complete` (`indexed_version = GREATEST(…, v)`, chunks, collection; guarded by the token). Permanent (`RagInputError`, `retryable: false`) → `fail` (marks `failed_version` only while v is still current) + ack; transient → `release` + retry tier by attempt; last attempt → `exhausted`; shutdown abort → `releaseForShutdown` (attempt refunded) + requeue. Given-up versions are acked, not dead-lettered: `failed_version` holds the state, the DLQ holds only messages nobody can process.
- **E4 settings** (`DOCUMENT_INGEST_SETTINGS`): prefetch 2, maxAttempts 5, deadline 120 s, lease 180 s, requeue pause 5 s, drain 25 s + 5 s. Deadline/lease are hypotheses (step 6 measures a real document).
- **E5 worker.** `documents.ingest` topology is declared on every (re)connect; the consumer starts only with RAG config and `EMBEDDING_PROVIDER=ollama` (else a startup warning, messages wait in the queue). The Gemini embedding stub's refusal is now `RagUpstreamError(retryable: false)` (was a plain `Error` → would have been retried 5×).

**Observability (step 5, 2026-12-03):**

- Metrics (worker): `document_ingest_deliveries_total{outcome}` (all 14 outcomes pre-created at 0, incl. `handler_threw` from the consumer), `document_ingest_duration_seconds{outcome=ok|error}` (chunk + embed + Qdrant of one claimed attempt; buckets to 120 s = deadline), `document_ingest_chunks_total` (only when the result was recorded). `rag_stage_duration_seconds`: document embeds are now `operation="ingest"` (were `retrieval` — would have moved the query-time embed latency), Qdrant writes are stage `index` / operation `ingest` (one per upsert batch + the stale delete). Existing dashboards/alerts filter on `operation`, unaffected.
- Spans: `document ingest delivery` (attrs `document.id`, `document.version`, `document.ingest.outcome`) → `document ingest claim` (result, attempt), `document ingest index` (attempt, chunk count, collection; children `rag embed` per chunk, `rag index` per write), `document ingest retry` (queue, failed attempt, reason, published). Never content or `source` (a path may be sensitive).
- Alerts (`movies.rules.yml`, tests in `movies.rules.test.yml`, 5 mutations caught): `DocumentIngestDeadLetterQueueNotEmpty` (warning, state), `DocumentIngestFailures` (warning: any `failed|exhausted` in 15 m — needed because given-up versions are acked, not dead-lettered). Runbooks in `docs/progress/observability.md`. Not added: consumers-missing (the consumer is absent by design without Ollama) and backlog alerts — revisit after step 6 numbers.

Failure modes:

- Partial batch write: batch 1 of v+1 written, batch 2 fails → mixed chunks until the retry completes (`// LAB:` in `replaceDocumentChunks`; production: index into a fresh version and switch).
- Crash between `replaceDocumentChunks` and marking `indexed_version` → redelivery rewrites the same IDs, state converges.
- Delete of stale points fails → `RagUpstreamError(stage "index")`, retryable by status; old chunks stay until the retry.
- Lease expiry while a worker still writes (GC pause, stopped process) could let a stale worker overwrite a newer version's points: Qdrant has no conditional writes, so the PG lease token can't fence them. Mitigation in the step 4 design: deadline (120 s) < lease (180 s) + abort check before every Qdrant write (`// LAB:`).
- Embedding-profile switch: an already indexed version is a duplicate for the consumer → re-index with `--force` (no automatic detection via `indexed_collection` yet).
- Message dead-lettered by the broker (delivery-limit, crash loop) → document stays pending with nothing queued; DLQ alert comes in step 5, fix = producer `--force` (no reconciliation sweep).
- Shared shutdown abort: the first consumer whose drain times out aborts both consumers' in-flight work (one `AbortController` in `worker.ts`; `// LAB:`).

**Live run (step 6, owner, 2026-12-03; worker with `EMBEDDING_PROVIDER=ollama`, `nomic-embed-text`):**

- `npm run ingest:documents -- eval/corpus` → 6 × `created` v1; worker: 6 × `indexed` on attempt 1, 297 chunks (`indexed_version = 1`, no `failed_version`/`last_error`). Re-run → 6 × `unchanged`, no new message.
- `tracing.md` edited → `updated` v2 (only that file) → indexed, 123 chunks (v1: 95); ~3.9 s from the producer's commit to `Document indexed` (outbox → relay → broker → consumer → chunk/embed/Qdrant → PG). Reverted → v3, 95 chunks. Qdrant after v3: 95 points for the document, **0 points of other versions** → the 28 chunks of v2 (95–122) were deleted: stale delete proven (v2 alone overwrote 0–94 in place and couldn't prove it).
- Worker metrics after 8 indexings: `document_ingest_duration_seconds` avg **2.05 s** per document (16.4 s / 8; largest 123 chunks); `document_ingest_chunks_total` 515 = 297 + 123 + 95; Qdrant writes 27 (19 upsert batches + 8 deletes) in 0.32 s total (~12 ms each); embed 515 calls, avg **0.61 s per call**. Embed ≈ 98% of indexing time.
- **Deadline/lease:** ~32 ms wall per chunk (32 embeds in parallel per batch) → a 1 MB document (~1500 chunks, estimate) ≈ 50 s by linear extrapolation < 120 s deadline < 180 s lease. Kept; a large document was not tried (hypothesis).
- **Finding — Ollama contention (measured 2026-12-03, `docs/perf/baseline.md` → P7.4 Ollama contention: search p95 42 → 911 ms during ingestion at 2 req/s, max 1.1 s, 0 × 504; deadline not reached at this load):** 0.61 s per embed is queueing, not model time: a batch sends up to 32 concurrent requests and Ollama serves them almost serially. The metrics are separate (`operation="ingest"` vs `retrieval`), but query-time embeds of `POST /v1/rag/answer` / search share the same Ollama queue during ingestion and may hit the 5 s search deadline. Options if it matters (k6 search during an ingest): bound ingestion embed concurrency, or one `/api/embed` call per batch (accepts an array). **Bounded 2026-12-13** (owner-approved): `INGEST_EMBED_CONCURRENCY = 2` per document in `replaceDocumentChunks` (`mapWithConcurrency`, `src/utils/map-with-concurrency.ts`; Qdrant batches still 32) → at most prefetch 2 × 2 = 4 ingestion embeds in Ollama's queue per worker process instead of 64. One array call per batch rejected: it would hold Ollama for the whole batch, a query embed waits just as long. Expected (hypothesis, not measured): search p95 during ingestion close to the idle 42 ms + one embed; ingestion throughput roughly unchanged if Ollama really is near-serial (~32 ms wall per chunk above). Not re-measured: three `k6:contention` runs on 2026-12-13 were invalid (control 0–5.6%) because of the procedure, not the bound: kind worker not scaled to 0 (took 4 of 6 documents of a round) and `--force; sleep 1` rounds superseded each other in the queue (`superseded` 40) — fixed command in `load/k6/search-contention.ts`. **Valid re-run (owner, 2026-12-13): contention p95 911 → 106 ms (baseline 48 ms), max 124 ms, 0 × 504, overlap 100%** — `docs/perf/baseline.md` → P7.4 Ollama contention. Ingestion with the bound (owner metrics, 2026-12-13): 28 indexed, 0 failed/exhausted/retry, avg 2.24 s per document (2.05 s before, mean over different runs) — the feared deadline regression did not happen. LAB: per process, no cross-process bound, no priority for interactive embeds.
- Not reported: `npm run test:integration` with the two new documents int files; whether `scripts/create-qdrant-collection.ts` created the payload index (deletes worked either way — without it Qdrant scans the collection). No alert seen firing (no failure was provoked).

Verification step 4 (assistant, 2026-12-03): `npx tsc -p .` 0; unit `topology.test.ts` (+ pinned review arguments, document topology), `queue-consumer.test.ts`, `document-messages.test.ts`, `document-ingest-handler.test.ts` (22; 7/7 mutations caught), `review-consumer.test.ts` / `review-handler.test.ts` unchanged and green; full unit suite excl. route tests 668/668; `probe-span-safety` pass. Written, **not run** (owner): `document-ingestion.repository.int.test.ts` (claim rows, 5 concurrent claims → 1, lease takeover, version races with the producer, CHECKs). Not done: broker integration test for the document topology, live run (step 6).

Verification steps 1–3: unit tests `point-id.test.ts`, `qdrant-document.service.test.ts` (5 mutations caught), `qdrant-collection.service.test.ts`, `document-input.test.ts` (assistant, 2026-12-03); `documents.repository.int.test.ts` written, **not run** (owner); migration not applied/validated by the assistant (sandbox); `ingest-documents.ts --dry-run` on `eval/corpus` → 6 ok.

## Bugs found and fixed

- `b367483` (2026-12-03) — `upsertDocuments` wrote every batch twice (pre-existing since the first Qdrant script); now one upsert per batch with deterministic IDs. Found while planning P7.4.
- `8e0c876` (2026-11-16) — Qdrant query started even when cancelled during embedding, and a later Qdrant failure became an unhandled rejection (fatal in `server.ts`). Regression tests.
- D6 mutation checks (2026-11-22, all caught, code restored): no neutralization of context / question / title / description, title not single-line, `source` not single-line, regex without `\b`, case-sensitive regex.
- Block D: no production bugs found after the fact; behavior was proven by mutation checks during development (client getters, abort-reason precedence, `writableFinished`, wrap-after-abort, attempt/token metrics, review `operation` label, tokens per operation, `<movie>` block — all caught, code restored).

## Tests

Unit (Vitest, no network; Gemini/Qdrant clients, `node:timers/promises` replaced with `vi.mock`; logic under test is real). Counts from `npx vitest run src/modules/rag src/config/rag.test.ts src/infrastructure/rag-clients.test.ts src/utils/request-signal.test.ts` (assistant, 2026-11-22):

| File | # | Covers |
|---|---|---|
| `config/rag.test.ts` | 14 | none set → null, partial → fail fast, URL validation, timeout default/coercion, no values in messages |
| `infrastructure/rag-clients.test.ts` | 3 | lazy getters, `RagNotConfiguredError` without config |
| `utils/request-signal.test.ts` | 11 | deadline / disconnect / shutdown reasons, first reason wins, cleanup on `close`, already-aborted shutdown |
| `modules/rag/rag.errors.test.ts` | 20 | status extraction, transient classification, `toUpstreamError` pass-through rules |
| `modules/rag/rag-http-errors.test.ts` | 15 | full mapping table, signal reason over thrown error, fixed messages |
| `modules/rag/rag-metrics.test.ts` | 4 | `timeStage` outcomes incl. cancelled |
| `prompt-safety.test.ts` | 27 | tag variants escaped (case, spaces, attributes, unterminated), non-tags untouched (`<contextual>`, `Promise<T>`), idempotent; line-break variants (D6) |
| `context/context-builder.service.test.ts` | 12 | empty input/content, sort+dedup, metadata, minScore, maxChunks, char budget, `chunks` output, single-line header values with raw chunks (D6) |
| `embedding/embedding.service.test.ts` | 16 | task types, 768 dims, abortSignal, invalid vectors, typed errors, stage timing |
| `vector-store/qdrant-search.service.test.ts` | 24 | request building, validation, mapping, invalid payload, no body logging, cancellation incl. unhandled rejection, typed errors |
| `generation/gemini-generation.service.test.ts` | 26 | retry/backoff/jitter, non-retryable 4xx, timeout, cancellation, attempt/token metrics, no prompt in logs; `<question>` block + delimiters in context/question can't close blocks (D6) |
| `generation/movie-review-generation.service.test.ts` | 11 | prompt `<movie>` block, params, `operation: "review"`, empty title; `</movie>` in title/description, single-line title (D6) |
| `knowledge-base-search.service.test.ts` | 5 | pass-through of options/signal, retrievedChunks |
| `rag-service.test.ts` | 9 | empty-context skip (+ skipped metric), sources/metadata, signal forwarding, errors |

HTTP (supertest; need local port binding → run by the owner): `src/routes/rag.test.ts`, `src/routes/movie-review.test.ts` — validation limits, 503 not configured, empty-context fallback, 503 after retries, 504 on deadline (shortened via `rag-deadlines.ts` mock) incl. bare SDK `AbortError`, client disconnect aborts the pipeline, shutdown aborts in-flight with 503; review: 404 without Gemini, 400 non-uuid, DB failure → 500, no generation after a deadline during the DB read, nothing persisted.

- Pitfall (kept): promises returned through `vi.fn()` get handlers attached by Vitest → unhandled rejections are hidden. Return them outside the spy (see `qdrant.respond`).

## Known issues / limitations / TODO

Numbering of the 2026-11-16 list is kept; resolved items are struck through.

1. ~~No overall deadline~~ — **resolved (D1–D4)**: per-request deadline 5 s / 30 s; Qdrant client timeout 5 s (`QDRANT_TIMEOUT_MS`). Remaining: embedding has no timeout of its own (bounded by the caller's signal only — scripts have none); deadlines are unmeasured hypotheses.
2. ~~`minScore` default 0 → weak context still calls Gemini~~ — **resolved 2026-12-02 (P7.3)**: per-profile default, nomic 0.65 (eval), Gemini 0 (not measured). Residual: scores of answerable and negative questions overlap, so 7 of 10 negatives still get context; 0.65 is a hypothesis on 57 questions.
3. ◐ Chunks are very short (3 chunks ≈ 722 chars of context). Cause (2026-12-02): there was **no chunker** — `scripts/test-qdrant-upsert.ts` upserts hand-written one-sentence chunks; legacy `src/modules/ingestion/*.ts` are empty files. Chunker + defaults done (P7.3: `DEFAULT_CHUNKING` 800 / 120 / min 100); used by queue ingestion since P7.4 (2026-12-03). Residual: the live collection still holds the 5 hand-written points of `scripts/test-qdrant-upsert.ts` (random IDs) — delete them or re-create the collection and re-ingest.
4. ~~No max length for `question`/`query`~~ — **resolved (D2/D3)**: 1000 chars, `limit` ≤ 20.
5. ◐ **Prompt injection via delimiters — structural part resolved (D6):** `</context>`, `</movie>`, `</question>` in untrusted text are neutralized; header fields are single-line. Remaining (see "Prompt injection: threat model"): instructions inside data, Unicode look-alike tags, header-like lines inside chunk content.
6. ~~Plain `Error` everywhere~~ — **resolved (D1)**: `RagInputError`, `RagUpstreamError{stage, retryable}`, HTTP mapping separate.
7. One invalid Qdrant point fails the whole search (`validatePayload` throws → 502).
8. Empty Gemini response is not retried (→ 502); 408 not in retryable statuses (deliberate, revisit if seen).
9. ~~Clients load `.env` themselves; `QDRANT_URL!` unvalidated~~ — **resolved (D0)**. Side effect: RAG scripts that import generation now need `PG_*` again (logger → `env.ts`) and also load `metrics.ts` (`collectDefaultMetrics`); effect on script exit not checked.
10. ~~768 / collection name duplicated across files~~ — **resolved (P7.2)**: `EMBEDDING_PROFILES` is the only source.
19. ~~`QdrantDocumentService.upsertDocuments` upserts every batch twice and uses random point IDs~~ — **resolved 2026-12-03 (`b367483`)**. Residual: points written earlier by `scripts/test-qdrant-upsert.ts` keep their random IDs; re-running it adds the deterministic copies once (local `technical_documents_nomic` was filled once on 2026-12-03 by the owner).
11. ~~`console.*` in generation; no RAG metrics~~ — **resolved (D3)**. `console.*` remains only in `qdrant-collection.service.ts` (scripts). Service logs have no `requestId` (no request context until P6).

New (block D):

12. `usageMetadata` field names checked against `@google/genai@3.0.0` types only; its JSDoc says "not supported in Gemini API" → `rag_tokens_total` may stay 0. Verify on the first live run.
13. Aborted requests (499) never reach HTTP metrics (recorded on `finish`); stage metrics do record `cancelled`.
14. ◐ ~~No rate limit~~ / per-client token budget on billable endpoints (`// LAB:`). Every answer/review POST is billed; review is not idempotent (no `Idempotency-Key`). P7.5 in progress (2026-12-02): Redis token-bucket limiter (`src/infrastructure/rate-limiter.ts`, design and failure modes in its header) wired to `POST /v1/rag/answer` and the review POST via `rateLimit()` (`src/utils/rate-limit.ts`: per-IP + global bucket, 429 + `Retry-After`, fail-closed 503 when Redis fails, decisions in its header); limits and metric in `docs/learning/current-phase.md` → P7.5. Proved with k6 (owner, 2026-12-02: allowed counts = token-bucket formula, `docs/perf/baseline.md` → P7.5). Open: per-request token budget (D4, deferred by the owner 2026-12-02), alert on `limited_global` / `error` (P7.6).
15. Review allowed for any movie status (`draft`/`archived`) — no requirement given; open decision.
16. Response casing is mixed across the API (movies snake_case, RAG/review camelCase) — pre-existing.
17. ◐ ~~No alerts or Grafana panels for `rag_*`; no SLO~~ — P7.6 closed 2026-12-03: promtool-tested alerts `RagGenerationFailing`, `RagUpstreamRetries`, `RateLimit*`, the `POST /v1/rag/answer` SLO, Grafana row "RAG answer & rate limiting (P7)" (details, runbooks: `docs/progress/observability.md`). Open: live drills (deferred by the owner), so no alert has been seen firing.
18. `.env.example` should list the RAG variables (owner; the assistant can't read or write `.env*` — permission settings). 2026-12-01: the assistant drafted the full file (all `src/config/*.ts` variables, placeholders only) in the session; the owner saves it. `.gitignore` line 3 ignores `.env.example` explicitly → replace with `!.env.example` to commit it (owner decision). 2026-12-02: `!.env.example` committed (`0c5bf60`); the owner copied the assistant's file to `.env.example`; **not committed** (the assistant can't read it to check it; owner commits).
20. Six golden questions are missed by every chunking config (list in "Retrieval eval"). Analysed 2026-12-02: dilution of one table row / bullet in multi-topic chunks (5/6) + 3 golden-set defects (fixed). Re-run + table-aware experiment (2026-12-02): `rag-client-disconnect` fixed only by table rows (not adopted); the rest are vocabulary/domain gaps, not chunking — open, out of P7 scope (query rewriting → P8, or another embedding model).
21. Golden set written by the assistant after reading the corpus → likely lexical bias even in `paraphrase` questions; 3 defects fixed 2026-12-02; full owner review pending.

## Not implemented

- ◐ Retrieval quality evaluation — **eval done in P7.3 (2026-12-02)**, see "Retrieval eval"; open: choose and apply `minScore` + chunking defaults, analyse misses, eval against real Qdrant (optional).
- Async review via RabbitMQ (P5): 202 + job, prefetch as rate limit, DLX on 503, persisted reviews.
- ~~Ingestion via queue with deterministic point IDs~~ — **done P7.4 (2026-12-03)**, live run proven (see "Ingestion via queue"). Open: HTTP endpoint (after auth), reconciliation sweep for pending documents; Ollama contention measured (latency ~22× at p95, no 504 at 2 req/s); embed concurrency bounded to 2 per document 2026-12-13, re-run: contention p95 911 → 106 ms.
- Agent tool wrapper for `KnowledgeBaseSearchService` (P8).
- ~~Tests for `qdrant-document.service.ts` / `qdrant-collection.service.ts`~~ (unit tests added 2026-12-03); opt-in integration run against real Qdrant/Gemini (billable → approval).
- ~~Tracing spans per stage (P6)~~ — **done in P7.1 (2026-12-01)**: `rag answer` → `rag knowledge-base search` → `rag embed` / `rag search`; `rag generate` → `rag generate attempt` (one per attempt, backoff between them, `rag.upstream.status`, `rag.retry_delay_ms`). Attributes: counts, stage, operation, outcome (`ok`/`error`/`cancelled` + `rag.abort_reason`; attempts also `timeout`/`retryable_error`), never query/prompt/chunk/answer text. Cancelled → status UNSET, no exception event (a deadline is still ERROR on the HTTP server span via 504). Code `src/modules/rag/rag-spans.ts`, test `rag-spans.test.ts`.
