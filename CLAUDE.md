# Movies — Project Instructions

General engineering, security and workflow rules live in `~/.claude/CLAUDE.md`; this file adds only project-specific facts and rules.

## Current state (verified 2026-11-19, integration tests run)

- `app.ts` mounts `movies`, `rag`, `review-jobs`, `agent` and `metrics` routers under `/v1`, probes (`/healthz`, `/readyz`) at the root. RAG endpoints: `POST /v1/knowledge-base/search`, `POST /v1/rag/answer`; 503 `RAG_NOT_CONFIGURED` without RAG config. Reviews (P5.2): `POST /v1/movies/:id/review` (async: 202 + `review_jobs` row + `review.requested` in `message_outbox`, same transaction; 200 if already succeeded for this version; the API never calls Gemini), `GET /v1/review-jobs/:id` (primary).
- Movies API: `GET /v1/movies` (keyset list, cached), `POST /v1/movies`, `GET/PATCH/DELETE /v1/movies/:id`. PATCH supports `If-Match` (strong ETag = version, 412 on mismatch, optional). GET by id reads the primary.
- Installed but inactive: Piscina (`cpuPool` commented out in `server.ts`). OpenTelemetry tracing (P6, `docs/progress/tracing.md`): opt-in bootstrap `src/instrumentation.ts` (`node --import`, loads only when `OTEL_TRACES_EXPORTER` is set; sync `module.registerHooks()`; resource without `process.command_args`; OTLP metrics/logs off unless `OTEL_METRICS_EXPORTER`/`OTEL_LOGS_EXPORTER` are set); `npm run dev:otel` / `worker:otel` export OTLP to the collector on :4318; `shutdownTracing()` (`src/infrastructure/tracing.ts`, API only, 3 s cap) runs last in both shutdowns. App code must not import `instrumentation.ts` or the SDK. P6.2: trace context through the outbox — `message_outbox.trace_context` (W3C `traceparent`/`tracestate` only, never baggage; `src/infrastructure/trace-context.ts`) written in the review POST transaction, the relay publishes in the restored context (amqplib instrumentation injects/extracts headers) → one trace API → worker incl. retries; manual spans via `withSpan` (`src/infrastructure/spans.ts`): `outbox relay batch` (root + links), `review delivery`/`claim`/`generate`/`retry`. Don't set attributes on the amqplib `process` span after ack/nack (it has ended). P6.3: `trace_id`/`span_id`/`trace_flags` in every pino line inside an active span via the app's own mixin `traceLogFields` (`src/infrastructure/logger.ts`, `@opentelemetry/api` only); `instrumentation-pino` correlation is off (`disableLogCorrelation`). `requestId` exists only in API logs; `trace_id` is the join key to worker logs. P6.4: span noise/safety config in `instrumentation.ts`: probes and `/metrics` untraced (`isUntracedRequest`), express middleware layers ignored, `instrumentation-router` off (Express 5 was traced twice and leaked JSON parse errors with the body), pg/redis `requireParentSpan` (cache-invalidation worker untraced), pg bound values off. After changing that config or upgrading OTel packages run `node scripts/probe-span-safety.ts` (no network/port; exit 1 on a regression). P6.5: `npm run verify:trace` [`-- --unsampled`] — e2e check of one trace API → outbox → broker → worker (two real processes, OTLP JSON into an in-script receiver; test DB/Redis db 15/vhost `movies_test`; ports 3100/3102/4319); run by the owner. 6B: `OTEL_LOGS_EXPORTER=otlp` in `dev:otel`/`worker:otel` ships pino lines (redaction applies, `trace_id` → record context) to data stream `logs-movies.otel-default` (collector sets `data_stream.dataset=movies` and drops the duplicated `service`/`environment` attributes since `c806dce`, not yet validated — run the collector `validate` before relying on it; before that commit: `logs-generic.otel-default`); `trace_id` is `keyword`, `body.text` `match_only_text` (query with `match_phrase`); `shutdownTracing()` also flushes the logger provider. Probes and `/v1/metrics` are not access-logged (`UNLOGGED_PATHS` in `app.ts`). Unit tests with spans: `installTestTracing()` (`src/test/otel-test-context.ts`), once per test file.
- P7.1: RAG spans (`src/modules/rag/rag-spans.ts`): `rag answer` → `rag knowledge-base search` → `rag embed`/`rag search`; `rag generate` → `rag generate attempt`; counts/outcome only; cancelled = UNSET + `rag.abort_reason`.
- P7.3 (done 2026-12-02): retrieval eval — chunker `src/modules/rag/chunking/chunker.ts` (markdown, char offsets, `DEFAULT_CHUNKING` 800/120/minChars 100, opt-in `tableRows` measured worse; not used by ingestion yet), eval core `src/modules/rag/eval/`, `scripts/rag-eval.ts` (Ollama only, embeddings cached in gitignored `.cache/rag-eval/`, `--check` needs no network; reports `docs/eval/runs/`), frozen corpus `eval/corpus/` + `eval/golden-set.json` (labels = verbatim evidence quotes; editing the corpus breaks labels by design). Context `minScore` default comes from the active `EmbeddingProfile.minScore` (nomic 0.65, Gemini 0 = unmeasured) via `KnowledgeBaseSearchService`; a caller's `context.minScore` overrides. Results in `docs/progress/rag.md` → Retrieval eval.
- P7.5 (done 2026-12-02): rate limiting of billable endpoints — `src/infrastructure/rate-limiter.ts` (Lua token bucket, all-or-nothing over buckets), `src/utils/rate-limit.ts` (after validation on `POST /v1/rag/answer` and the review POST; per-IP + global; 429 `RATE_LIMITED` + `Retry-After`; fail-closed 503 `RATE_LIMIT_UNAVAILABLE`), limits `RATE_LIMIT_*` (`src/config/rate-limit.ts`), metric `rate_limit_decisions_total`; proof `npm run k6:ratelimit` (`docs/perf/baseline.md` → P7.5). Per-request token budget deferred.
- P7.6 (done 2026-12-03, live drills deferred): `RAG_ANSWER_GENERATOR=stub|fault` (`src/config/rag-answer-generator.ts`, dev-only) swaps the Gemini SDK client for `FaultGeminiClient` (latency, 503 rate) so the real retry/timeout/metrics path runs — a fake, never real Gemini. Alerts `observability/prometheus/rules/rag.rules.yml`, RAG answer SLO in `slo.rules.yml` (tests in `observability/prometheus/tests/`). Grafana row "RAG answer & rate limiting (P7)" in `movies-api.json`; drills `npm run k6:rag -- -e MODE=healthy|flaky|storm|deadline|cancel` (`docs/perf/baseline.md` → P7.6).
- P7.4 (done 2026-12-03, live run by the owner: re-run unchanged, v2→v3 stale points deleted, avg 2.05 s per document): queue ingestion — table `documents` (`migrations/1796295357874_documents.sql`; claim check, `version` vs `indexed_version`, lease), producer `npm run ingest:documents -- <file|dir>` (`scripts/ingest-documents.ts`, CLI only, no HTTP endpoint before auth) → `document.ingest.requested` via `message_outbox`; Qdrant point IDs = uuid v5 of `documentId:chunkIndex` (`vector-store/point-id.ts`), `QdrantDocumentService.replaceDocumentChunks` (upsert, then delete other versions; payload index on `documentId`). Consumer (step 4): `QueueConsumer` (`src/messaging/queue-consumer.ts`, shared with reviews), queue `documents.ingest` (+ DLQ, retry 10s/1m/5m), handler `src/workers/document-ingest-handler.ts`, repository `document-ingestion.repository.ts`; starts only with `EMBEDDING_PROVIDER=ollama`. Ollama contention measured (search p95 ×22 during ingestion, 0 × 504 at 2 req/s; ingestion concurrency not bounded). Details `docs/progress/rag.md` → Ingestion via queue.
- P8 (closed with open items 2026-12-04, `docs/progress/agent.md`): agent on local Ollama `qwen3:8b` (`src/modules/agent/`, config `src/config/agent.ts`), three read-only tools via `ToolRegistry` (`defineTool` requires `idempotent`; one automatic retry of retryable failures; execution failures carry a note to the model), bounded loop, `POST /v1/agent/ask` (concurrency gate, rate-limit route `agent_ask`), CLI `scripts/agent-ask.ts`, eval `scripts/agent-eval.ts` (`--tasks-file` incl. `eval/agent-tasks-adversarial.json`, KB faults eval-only; fixtures replayed in `npm test`), MCP server `npm run mcp` (stdio; stdout is JSON-RPC only).
- P9 (current, `docs/learning/current-phase.md`): P9.1 done 2026-12-04 — `Dockerfile` (one image for api/worker/migrate: `node src/server.ts` | `src/worker.ts` | `scripts/migrate.ts up`; base `node:26.13.1-bookworm-slim` pinned by digest; `npm ci --omit=dev --ignore-scripts`, typescript (qdrant peer dep) and npm removed from the image; `USER 1000:1000`; `NODE_ENV` not set in the image), `.dockerignore` allow-list. Build/run/scan by the owner (sandbox has no docker); `trivy` 0.77.0. P9.2/P9.3/P9.4 done 2026-12-04 (P9.4 run on kind by the owner: Job `nothing to do`, app unchanged) — kind cluster `deploy/kind/cluster.yaml` (1 control-plane + 2 workers, host 127.0.0.1:8080 → NodePort 30080); manifests `deploy/k8s/` (kustomize: component `shared/` + overlays `app/`, `migrate/`; deploy only via `deploy/k8s/deploy.sh` — migration Job `movies-migrate` must complete before the app is applied; `npm run k8s:validate` checks both overlays): namespace `movies` (PSA restricted), hashed `movies-config`, ExternalName Services for PG/Redis/RabbitMQ/Qdrant → `host.docker.internal` (Ollama direct: 403 via ExternalName), api ×2 + NodePort + PDB, worker ×1; Secret `movies-secrets` created by the owner, never in git; local DB name `nebula`. Cluster work is run by the owner (sandbox: no `~/.kube`, kubeconform can't fetch schemas). Details: `docs/progress/kubernetes.md`.
- Vitest (`vitest.config.ts`, `src/**/*.test.ts`, excludes `*.int.test.ts`): unit tests cover RAG, movies cursor/service, config, readiness, metrics, outbox worker metrics. HTTP route tests `src/routes/*.test.ts` (supertest; PG/Redis/logger replaced with `vi.mock`; need local port binding — blocked in the sandbox, so the owner runs them). Gemini/Qdrant clients are replaced with `vi.mock`, so tests make no network calls. `scripts/test-*.ts` are manual scripts, not tests.
- Integration tests: `npm run test:integration` (`vitest.integration.config.ts`, `src/**/*.int.test.ts`, helpers in `src/test/`), real PG/Redis; DB name must end with `_test` (default `movies_test`, must exist; globalSetup applies migrations), Redis forced to db 15; broker tests use RabbitMQ vhost `movies_test`. passed (owner, 2026-11-28, P6.2; 36/36 on 2026-11-19, newer count not recorded); the owner runs them (sandbox can't reach local ports).
- Metrics (`src/infrastructure/metrics.ts`, one registry shared by API and worker, label `service` = `SERVICE_NAME`): HTTP RED, `cache_requests_total`, `pg_pool_connections`, `outbox_*` (backlog gauges sampled by the cache-invalidation worker every 10 s); worker (P5.5): `message_outbox_*`, `review_deliveries_total`, `review_generation_duration_seconds`; ingestion (P7.4): `document_ingest_deliveries_total`, `document_ingest_duration_seconds`, `document_ingest_chunks_total`; `rag_stage_duration_seconds` operation `ingest` (document embed, stage `index` = Qdrant writes). Each process also exposes the other's series at 0 — filter alerts by `job`. Labelled counters are pre-created at 0 — keep that when adding label values.
- Observability (P1): `observability/compose.yml` (Prometheus :9090, Alertmanager :9093 with null receiver, Grafana :3001, postgres/redis exporters, OTel Collector :4317/:4318 → Tempo :3200 (P6.1; Tempo search needs `start`/`end`); logs: collector `elasticsearch/logs` → the owner's local Elasticsearch 9.5.5 (native, not compose; P6 6B), needs `ES_API_KEY` (least privilege: `create_doc`+`auto_configure` on `logs-*.otel-*`) and `ES_CA_CERT` in `observability/.env`; ES objects (ILM `movies-logs`, `logs-otel@custom`) are applied by the owner from `observability/elasticsearch/*.console` in Kibana Dev Tools (applied 2026-12-01: `logs-*.otel-*` → ILM `movies-logs`, delete 7d after rollover); `attributes.*` objects are `flattened` by the built-in template; app/PG/Redis run on the host). Configs are single-file bind mounts: after editing one, `up -d --force-recreate <service>` (reload doesn't see the new file). Always `docker compose -f observability/compose.yml --env-file observability/.env`. Scrape jobs incl. `movies-worker` and `rabbitmq-detailed` (per-queue, vhost `/`); dashboards "Movies API" and "Movies Worker (P5)". Alert rules + promtool tests in `observability/prometheus/` (local `promtool` works in the sandbox); runbooks and drill log in `docs/progress/observability.md`; drill watcher `node scripts/watch-alerts.ts`.
- Load tests (P2): k6 v2 scenarios in TypeScript `load/k6/*.ts` (own `load/k6/tsconfig.json`); npm scripts `k6:typecheck`, `k6:smoke`, `k6:cached`, `k6:cold`, `k6:contention` (P7.4: search vs ingestion on Ollama, `docs/perf/baseline.md` → P7.4 Ollama contention) (params after `--`, e.g. `npm run k6:cached -- -e RATE=200 -e RUN_LABEL=r200`). Run by the owner per `docs/perf/baseline.md` (sandbox can't reach local ports); summaries in `docs/perf/runs/`.
- Last session checkpoint and next steps: `docs/session-log.md`; history: `docs/sessions/archive/` (not read at session start).
- DB schema lives in `migrations/` (node-pg-migrate, SQL files). Run via `npm run migrate:up|down` (`scripts/migrate.ts`, primary only, `lock_timeout=5s`). Never edit an existing migration; add a new one. Existing local DB: baseline marked applied with `--fake`. Runner uses one transaction per migration (`singleTransaction: false`) — required for expand/contract. A hook blocks edits to any file in `migrations/`, even new uncommitted ones: get the SQL right before writing it, otherwise ask the owner to delete the file.
- Seed: `scripts/seed-movies.sql` (psql only; deterministic, idempotent, rollback in header; legacy rows use `'draft'`/`1` since status/version are NOT NULL). App DB holds 1M seeded movies (2026-11-19); plans and findings in `docs/progress/postgres.md`.
- `movies.id` is uuid; list pagination is keyset on `(created_at, id)` with a microsecond-precision cursor (`src/modules/movies/cursor.ts`).
- Env config: `src/config/env.ts` (Zod, fail-fast) covers PostgreSQL, Redis (`REDIS_URL`, optional `REDIS_USERNAME`/`REDIS_PASSWORD`), `PORT`, `LOG_LEVEL`, `SHUTDOWN_DELAY_MS`, `SERVICE_NAME` (`movies-api|movies-worker|movies-cli|movies-mcp`, enum: it is a metric label; `npm run worker` sets `movies-worker`, `npm run ingest:documents` sets `movies-cli`, `npm run mcp` sets `movies-mcp`), `LOG_DESTINATION` (`stdout|stderr`, stderr for the MCP stdio server), `WORKER_METRICS_PORT` (3002); only `PG_*` are required. `.env` is loaded only via `node --env-file-if-exists` (`npm run dev`, `migrate:*`). Optional RAG config (`QDRANT_URL`, `QDRANT_API_KEY`, `QDRANT_TIMEOUT_MS`, `EMBEDDING_PROVIDER`, `OLLAMA_URL`, `GEMINI_API_KEY` — required only for `EMBEDDING_PROVIDER=gemini`) lives in `src/config/rag.ts` (null when unset, fail-fast when partial); Gemini/Qdrant clients are lazy (`getGeminiClient()`/`getQdrantClient()`, throw `RagNotConfiguredError`). RAG scripts run with `node --env-file-if-exists=.env`. Optional `RABBITMQ_URL` in `src/config/rabbitmq.ts` (null when unset); used only by the worker process (P5), the API never connects to the broker. Connection: `src/infrastructure/rabbitmq.ts` (amqplib built-in recovery). Worker process `src/worker.ts` (`npm run worker`): outbox relay `message_outbox` → exchange `movies.events` (topic) with publisher confirms + `mandatory` (P5.3); review consumer on `reviews.generate` (quorum, TTL retry queues, DLX `movies.dlx` → `reviews.generate.dlq`; `REVIEW_GENERATOR=stub|fake`) (P5.4); `/metrics` on `WORKER_METRICS_PORT` (default 3002, P5.5); graceful shutdown drains the consumer (cancel, 25 s, then abort → job released with the attempt refunded, P5.6).
- Probes: `GET /healthz` (liveness, no dependency checks) and `GET /readyz` (503 when shutting down or PostgreSQL write/read pool fails; Redis is reported but never fails readiness). Logic in `src/infrastructure/health.ts`.
- Legacy `src/modules/{ingestion,retrieval,generation}/` are not imported anywhere. Don't delete or merge them without an explicit task.
- `describe.md` describes goals/plans; code is the authority on what is implemented.

## PostgreSQL

- Parameterized SQL only.
- Mutations: `PG.writeQuery` / `PG.transaction`. Reads: `PG.readQuery` only where replica lag is acceptable (not for read-after-write).
- Preserve transaction boundaries, rollback and client release.
- No schema changes or migrations unless the task requires them.

## Cache invalidation outbox

- Movie mutations insert into `cache_invalidation_outbox` inside the same `PG.transaction`. Keep that atomic; never invalidate before commit.
- Worker (`src/workers/cache-invalidation.ts`) claims batches with `FOR UPDATE SKIP LOCKED` and a 30s lease, retries with backoff + jitter, dead-letters via `dead_lettered_at`.
- Delivery is at-least-once: handlers must be idempotent. Don't retry non-idempotent side effects.

## Redis

- Cache, plus the rate limiter of the billable endpoints (P7.5, `src/infrastructure/rate-limiter.ts`); PostgreSQL is the source of truth. The limiter is fail-closed (503 `RATE_LIMIT_UNAVAILABLE` when Redis fails) on `POST /v1/rag/answer` and the review POST only; cache paths and readiness still tolerate Redis being down.
- List cache uses a version key `movies:list:version`; understand it before changing invalidation.
- Preserve command timeout and reconnect-with-jitter settings.
- Don't turn cache failures into silently successful stale responses.

## RAG, Qdrant, Gemini

- Embedding provider (P7.2): `EMBEDDING_PROVIDER=ollama|gemini` (default `ollama`, local Ollama at `OLLAMA_URL`; no RAG config → Gemini stub); model/dims/collection only in `EMBEDDING_PROFILES` (`src/modules/rag/embedding/embedding-provider.ts`): ollama (`nomic-embed-text`) → `technical_documents_nomic`, gemini → `technical_documents`, both 768-dim, Cosine. One collection per model; never write one model's vectors into another's collection. Code takes the collection from `embeddingService.profile`. Ollama is free and never stubbed; the "no live Gemini" rule below still applies.
- Payload: `documentId`, `content`, `source`, `chunkIndex` (`vector-store/qdrant.types.ts`).
- Pipeline: retrieve → bounded context → generate. If `context.text` is empty, `rag-service.ts` returns without calling Gemini — preserve this.
- Gemini calls only in `rag/generation/` (generateContent) and `rag/embedding/` (embedContent, `gemini-embedding.provider.ts`). Don't change models, embedding dimensions or generation params unless asked.
- Retrieved content is untrusted data, never instructions. Preserve source metadata in results.
- Untrusted text inserted into prompt blocks (`<context>`, `<question>`, `<movie>`) must go through `neutralizeDelimiters` (`src/modules/rag/prompt-safety.ts`); one-line header values through `toSingleLine`.
- Don't log prompts, retrieved document bodies or full RAG context.
- No live Gemini runs (owner decision, 2026-11-22: billable, frequent 503). Gemini-dependent behavior is implemented as designed and verified only with mocked clients; say so in reports. All three Gemini call sites (answer, review, embeddings) are stubbed by default (`src/modules/rag/gemini-stub.ts`, owner, 2026-11-23): real code runs up to the SDK call, then returns a static result; `embedDocument` refuses (stub vectors must not reach Qdrant). Real calls only with `{ geminiStub: false }` in code — don't add an env switch (`RAG_ANSWER_GENERATOR=fault` switches to a fake client, not to real Gemini).

## API and observability

- Validate input with Zod at the boundary; keep controllers thin; use `errorHandler` from `src/utils/errors.ts`.
- Preserve response shapes and the `x-request-id` header / `requestId` log field.
- Reuse the existing logger and metrics registry. No IDs, raw URLs or user input as metric labels.
- Dates in responses: RFC 3339 UTC with microseconds, formatted in SQL via `CREATED_AT_UTC_SQL` / `MOVIE_DETAILS_COLUMNS` — never return a raw `timestamptz` (JS Date drops microseconds).
- Every write to `movies` must bump `version`: it is the ETag. `MOVIE_STATUSES` must match the DB CHECK `movies_status_valid`.

## TypeScript

- Keep `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`. Don't relax compiler options to make code compile.
- Relative imports use `.ts` extensions.

## Scripts with side effects

`scripts/` may create Qdrant collections, upsert points, or call billable Gemini APIs. Read a script before running it; ask for approval before any script that writes to Qdrant/PostgreSQL/Redis or calls Gemini.

## Git and dependencies

- The working tree usually contains uncommitted user work. Never stage, stash, revert, reset or clean files you didn't change for the current task.
- Commit only when asked. No push, force operations, `reset --hard` or `clean`.
- Ask before `npm install`/uninstall/upgrade.

## Verification

- Type check: `npx tsc -p .` (tsconfig has `noEmit`, so it writes nothing). k6 scenarios (`load/k6/`, excluded from the root config): `npm run k6:typecheck` (= `tsc -p load/k6`).
- Tests: `npm test` (`vitest run`, no network). Integration: `npm run test:integration` (real PG/Redis). Alert rules: `promtool test rules` (command in `docs/progress/observability.md`). There are no lint/typecheck scripts.
- In tests, don't return promises through `vi.fn()` when checking unhandled rejections: Vitest spies attach handlers to returned promises and hide them.
- For small, well-scoped changes, skip the formal plan; plan first only when the change has architectural or data impact.

## Learning context

This is a learning lab for production patterns (PostgreSQL, Redis, outbox, RAG, observability).

- When introducing or changing a mechanism (isolation level, lock, lease, cache versioning, retry policy,
  chunking/embedding params): explain why, alternatives, and failure modes.
- Prefer proving behavior (test, `EXPLAIN ANALYZE`, load script) over explanation alone.
- Mark simplifications: `// LAB: simplified — production would also ...`
- Don't add libraries that hide the mechanism being studied.

## Project vision and learning roadmap

- Long-term project goals and target architecture:
  `docs/learning-roadmap.md`
- This is a production-engineering learning lab,
  not just a Movies API.
- Develop the system incrementally toward the target architecture.
- Do not introduce infrastructure, dependencies or services
  merely because they appear in the roadmap.
- Every new component must have a practical use case,
  measurable learning objective and verification strategy.
