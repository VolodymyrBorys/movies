# Tracing and centralized logging (P6) — progress

_Started 2026-11-27 · branch `p6-tracing` (from `master` `f37747f`) · Code is the source of truth. Plan, step checklist and owner decisions: `docs/learning/current-phase.md`._

## Status

| Step | State |
|---|---|
| 6.0 spike: SDK bootstrap, does ESM patching work | done: live run 2026-11-28 (owner) — HTTP/express/pg/redis spans in the API, amqplib publish → process in the worker; results committed `8deabd3` |
| 6.1 Collector + Tempo, OTLP, flush on shutdown | done 2026-11-28: traces of both processes in Tempo (owner); post-review fixes re-run live 2026-11-28 (owner, "OK", no details recorded); collector-down failure mode not exercised |
| 6.2 trace context through the outbox, manual worker spans | done 2026-11-28: one trace API → outbox → relay → consumer (owner live run) |
| 6.3 `trace_id`/`span_id` in pino | done 2026-11-28 (assistant: unit tests + offline probe); live check of API/worker log lines pending (owner) |
| 6.4 span data safety, noise | done 2026-12-01 (assistant: unit tests + regression probe `scripts/probe-span-safety.ts`, `backend-reviewer`); live check in Tempo pending (owner) |
| 6.5 | 6.5a e2e check done 2026-12-01 (`scripts/verify-trace-e2e.ts`, `npm run verify:trace`; owner: sampled + unsampled pass, mutation caught); 6.5b k6: one run, mode unknown, overhead not measured (closed as is, owner); 6.5c tail sampling not started |
| 6B | 6B.0 discovery + 6B.1 shipping done 2026-12-01 (owner live run: API + worker lines correlated by trace_id in ES); 6B.2 planned (scrapes out of the access log implemented, uncommitted), steps 2–3 await approval |

## 6.0 — SDK bootstrap (spike)

| File | Role |
|---|---|
| `src/instrumentation.ts` | Loaded with `node --import ./src/instrumentation.ts` before the app. Off unless `OTEL_TRACES_EXPORTER` is set (and not `none`): tests and normal runs never load the SDK. `NodeSDK` + `getNodeAutoInstrumentations` (fs / dns / net off; redis `dbStatementSerializer` = command name only, so keys and cached values stay out of spans). `serviceName` = `SERVICE_NAME` (default `movies-api`); exporter, sampler, endpoint via standard `OTEL_*` env. Imports no app module (anything imported here loads before the hooks and stays unpatched). npm scripts unchanged. |
| `src/types/import-in-the-middle.d.ts` | Ambient types for `import-in-the-middle/register-hooks.mjs`: the package ships `register-hooks.d.ts`, TypeScript looks for `.d.mts` for an `.mjs` subpath (TS7016 otherwise). Mirrors the shipped declaration (3.5.x). |

### Decisions

- **ESM needs a loader hook.** The app is ESM (`"type": "module"`, native type stripping); `require`-patching (require-in-the-middle) alone doesn't see `import pg from "pg"`. import-in-the-middle wraps ESM module namespaces for the instrumentations.
- **`module.registerHooks()` (sync, in-thread) instead of `module.register("@opentelemetry/instrumentation/hook.mjs")`.** `module.register()` is deprecated in Node 26 (owner noticed the `@deprecated` hint); it also runs the loader on a separate thread with an IPC round-trip per module. `import-in-the-middle/register-hooks.mjs` → `register()`; needs Node ≥ 26.0.0 / 25.1 / 24.11.1 / 22.22.3 (`supportsSyncHooks()`, startup throws otherwise). Runtime: Node v26.13.1. `register()` without `include` hooks every module (cost not measured; an `include` list of instrumented packages is the option if startup/overhead matters).
- **Supported versions** (instrumentation READMEs, checked 2026-11-27): amqplib `>=0.5.5 <3` (we use 2.4.1), pg `<9`, redis `<7`, express `<6`, pino `<11`, undici `>=5.12`. Installed: `sdk-node` / `instrumentation` 0.300.0, `instrumentation-amqplib` 0.71.0, `import-in-the-middle` 3.5.3 (single copy).
- **amqplib 2.x has an `exports` map** (only `.` and `./callback_api`), but the instrumentation patches the internal `lib/channel_model.js`, `lib/callback_model.js`, `lib/connect.js` — reached through `require()` inside the CJS package, so patching works (probe below).

### Findings

- `process.command_args` is a default resource attribute: the whole command line ends up in every span batch — a secret passed as a CLI argument would leak. Drop it in 6.1 (resource detector config).
- `import * as http from "node:http"`: the namespace binding `http.request` is not wrapped, the default export's is; incoming requests are traced through `http.Server.prototype.emit` (wrapped). Outgoing calls via a named `request` import would be missed — we use `fetch`/undici.
- pg span names follow the newer semconv: `pg.query:SELECT <db name>`.
- Live run 2026-11-28 (console exporter; durations are in µs):
  - **amqplib propagates context by itself** through message headers: `reviews.generate process` (consumer, kind 4) is a child of `publish movies.events` (producer, kind 3, root span) in one trace, and the consumer's `UPDATE review_jobs` spans and the `Review generated` log (`trace_id`) belong to it. So 6.2 only has to bridge API → outbox → relay (make the stored context the parent of the publish); the publish → consume hop needs no manual inject/extract. Retry copies (republished inside the process span) most likely carry the context too — not verified.
  - **The relay's claim is not under a span**: each poll's `pg.query:WITH` (claim `UPDATE message_outbox`) is its own root trace, and the publish is a separate root. The `Outbox relay batch done` log has no `trace_id`. 6.2: manual span around claim → publish → mark.
  - **Noise for 6.4**: every outbox poll (cache-invalidation in the API, relay in the worker) emits `BEGIN`/`WITH`/`COMMIT` + `pg-pool.connect` even with an empty claim (~95 traces per minute-long run per process); Prometheus scrapes (`GET /v1/metrics`, worker `GET /metrics`) and `/healthz`; express emits 6–8 `middleware - *` spans per request (74× `middleware - patched`).
  - `instrumentation-pino` (part of auto-instrumentations) already adds `trace_id`/`span_id`/`trace_flags` to pino lines inside a span (6.3 partly free; check duplication/config there).

### Verification

- Assistant (2026-11-27): `npx tsc -p .` 0; unit 418/418 (excl. `src/routes`, `metrics-server.test.ts`). Offline probes with `OTEL_TRACES_EXPORTER=console node --import ./src/instrumentation.ts`: with `module.register()` — a `pg.connect` span (EPERM, sandbox) under a manual root span; with `registerHooks` — `pg.Client.prototype.query`, express `Router.route`, `http.Server.prototype.emit`, `ConfirmChannel.prototype.publish` (also `Channel.publish/consume/ack`, `connect`) and a node-redis client method all `__wrapped`. Wrapped ≠ spans emitted.
- Owner run 1 (`module.register()` version): only startup spans (`pg-pool.connect`, `pg.connect`, `pg.query:SELECT …`, `redis-connect`, `redis-PING`), `trace_id` present in pino logs; no HTTP spans — requests most likely not sent to this process. Run 2: started from the Kibana directory (an alias had `cd`'d there) → `ERR_MODULE_NOT_FOUND`; the `202` came from another server on :3000.
- Owner runs 3–5 (2026-11-28, `registerHooks` version, from the project root). Run 3: both processes exited with `EADDRINUSE` (:3000, :3002 held by other API/worker processes — also the likely cause of run 1). Run 4: HTTP spans `GET /v1/movies`, `POST /v1/movies/:id/review` (202) with express, pg `BEGIN/INSERT/SELECT/COMMIT`, redis `GET/SET`; no outbox row — that movie version already had an active review job (`ON CONFLICT DO NOTHING` → existing job returned), so the worker had nothing to publish. Run 5 (new movie → review): API `INSERT INTO movies` + `cache_invalidation_outbox`, `INSERT INTO review_jobs` + `message_outbox`; worker `UPDATE message_outbox` (claim), `publish movies.events`, `reviews.generate process`, 2× `UPDATE review_jobs`, `Review generated` — API and worker in separate traces, as expected before 6.2.
- Not verified: amqplib spans across a connection recovery; span flush on shutdown (`process.exit` in `server.ts`/`worker.ts`; console exporter is synchronous, OTLP batching in 6.1 is not).

Live run (owner), from the project root, after stopping anything on :3000:
```
OTEL_TRACES_EXPORTER=console node --env-file-if-exists=.env --import ./src/instrumentation.ts src/server.ts > /tmp/otel-api.log 2>&1
SERVICE_NAME=movies-worker OTEL_TRACES_EXPORTER=console node --env-file-if-exists=.env --import ./src/instrumentation.ts src/worker.ts > /tmp/otel-worker.log 2>&1
curl -s 'localhost:3000/v1/movies?limit=1' >/dev/null
curl -si -X POST localhost:3000/v1/movies/<id>/review
# ~15 s, Ctrl+C both; expected: GET /v1/movies, POST …/review, express spans, pg.query:INSERT,
# amqplib send/process spans in the worker (separate traces until 6.2)
```

## 6.1 — OTel Collector + Tempo, OTLP export, flush on shutdown

```
API / worker (host) ──OTLP http/protobuf 127.0.0.1:4318──▶ otel-collector ──OTLP gRPC──▶ tempo:4317
                                                              │ :8888 own metrics        │ :3200 query
                                                              ▼                          ▼
                                                          Prometheus               Grafana (Explore → Tempo)
```

| File | Role |
|---|---|
| `observability/compose.yml` | `otel-collector` (`otel/opentelemetry-collector-contrib:0.166.0`, published `127.0.0.1:4318` only; gRPC 4317 compose-internal) and `tempo` (`grafana/tempo:3.1.1`, `127.0.0.1:3200`, volume `tempo-data`); tags = newest stable on Docker Hub 2026-11-28 |
| `observability/otel-collector/config.yaml` | `otlp` receiver → `memory_limiter` → `batch` → `otlp_grpc/tempo` (plaintext in the compose network, bounded in-memory queue 1000, retry 1 s → 30 s, max 5 m); `health_check`; own metrics on `:8888` (`service.telemetry.metrics.readers`) |
| `observability/tempo/tempo.yaml` | Tempo 3 monolithic (`-target=all`, no Kafka), local storage, retention 48 h (`overrides.defaults.compaction.block_retention`); based on upstream v3.1.1 `example/docker-compose/single-binary` |
| `observability/grafana/provisioning/datasources/tempo.yml` | datasource `Tempo` (uid `tempo`); traces → logs, service graph not wired |
| `observability/prometheus/prometheus.yml` | job `otel-collector` |
| `src/instrumentation.ts` | resource detectors env + process (without `process.command_args`, `process.owner`) + host; `OTEL_METRICS_EXPORTER` / `OTEL_LOGS_EXPORTER` default to `none`; `instrumentation-pino` `disableLogSending` while logs are off (correlation mixin stays) |
| `src/infrastructure/tracing.ts` | `shutdownTracing(timeoutMs = 3000)` via `@opentelemetry/api` (`ProxyTracerProvider.getDelegate().shutdown()`), outcome `ok`/`disabled`/`timeout`/`error`, never throws; `flushTracing(log)` logs `timeout`/`error` and returns the outcome. Called last in the `finally` of the server/worker shutdown (server: capped at what is left of the 15 s force-exit budget) and before `process.exit` on the worker's startup-failure path; on `timeout` the caller does `process.exit()` (exit code already set) |
| `package.json` | `npm run dev:otel` / `worker:otel` (OTLP env + `--import`); `import-in-the-middle` now a direct dependency (owner `npm install`). `exporter-trace-otlp-proto` stays transitive: NodeSDK builds the exporter from env (owner, 2026-11-28) |

### Findings

- **NodeSDK 0.300 defaults the metrics and logs exporters to OTLP too** (`OTEL_METRICS_EXPORTER` / `OTEL_LOGS_EXPORTER` unset → `otlp`). With a collector on :4318, `instrumentation-pino` would ship every log line over OTLP — logs are 6B and need their own data-safety review. Both default to `none` in `instrumentation.ts` (env can override). During 6.0 the SDK most likely tried to export metrics to `localhost:4318` with nothing listening.
- **Tempo 3 search needs a time range**: `/api/search` without `start`/`end` ran with `range_seconds=0` and inspected 0 traces (empty result); with a range the same queries find the traces.
- **Single-file bind mounts + editors**: an edited `prometheus.yml` (written as a new file / inode) is invisible to the running container (`/-/reload` → `no such file or directory`); `up -d --force-recreate prometheus` fixes it. Same for every config mounted as a single file.
- Tempo 3 logs `level=error … "no jobs found"` from the backend worker every ~15 s on an empty store: benign.
- **A timed-out flush would keep the process alive** (review finding, verified in the SDK): the export continues after the 3 s race, and its timers are not unref'd (`BatchSpanProcessorBase` export timeout 30 s, `retrying-transport` backoff), while the force-exit timer is already cleared → exit delayed by up to ~30 s. Hence the explicit `process.exit()` on `timeout`.
- **`OTEL_LOGS_EXPORTER=none` alone doesn't stop `instrumentation-pino` from teeing every line** into `pino.multistream` + `OTelPinoStream` (parsed per line, sent to a no-op provider) → `disableLogSending` while logs are off (probe: no multistream with logs off, multistream with `OTEL_LOGS_EXPORTER=console`; `trace_id` in the line either way).
- Remaining resource attributes: `host.name`, `host.id`, `process.executable.path`, `process.command` (absolute paths with the home directory) — accepted for the lab. The explicit `resourceDetectors` list makes NodeSDK ignore `OTEL_NODE_RESOURCE_DETECTORS`.
- SDK-side export failures are silent unless `OTEL_LOG_LEVEL` is set (OTel diag logger); `shutdown()` resolves even when the final export fails, so `flushTracing` only reports timeouts/thrown errors. Lost spans are visible only in collector metrics (and not at all when the collector is down).
- Noise confirmed in Tempo: 4 of the first 5 unfiltered search results were worker poll traces (`pg.query:WITH/COMMIT`, `pg-pool.connect`) → 6.4.
- `process.command` (`argv[1]`) stays: the script path in normal runs (with `node -e` it is the first argument).

### Verification

- Assistant (2026-11-28): `npx tsc -p .` 0; unit 425/425 (excl. `src/routes`, `metrics-server.test.ts`), incl. 7 `tracing.test.ts` tests (real `TracerProvider` + `BatchSpanProcessor`: buffered span exported only by `shutdownTracing`; hung export → `timeout` in < 1 s; failing shutdown → `error`; no SDK → `disabled`; `flushTracing` warns on timeout/error, quiet on ok). `backend-reviewer` pass: no blockers; fixed: exit on flush timeout, pino log sending, server flush budget, `process.owner`, 4317 unpublished, `flushTracing` tests. Not changed: worker budget (3 s fits the 10 s reserve). Mutations caught: no `shutdown()` call (3 tests fail), no timeout race (timeout test fails). Offline probe (console exporter, extra CLI argument): no `process.command_args`, `NoopMeterProvider`, `shutdownTracing` → `ok`. `promtool check config --syntax-only` OK. `docker compose` blocked in the sandbox.
- Owner (2026-11-28): `compose config` OK; `otelcol validate` OK; Tempo `/ready`; smoke span (curl OTLP/JSON → collector → Tempo, read back by ID); `up{job="otel-collector"}` = 1; `npm run dev:otel` + `worker:otel`, new movie → review 202 → Tempo: `POST /v1/movies/:id/review` (movies-api), `publish movies.events` → `reviews.generate process` (movies-worker, one trace); collector accepted = sent = 1174, failed none, refused 0. Flush: `GET /v1/movies/:id` sent right before Ctrl+C of the API is in Tempo (strong but not conclusive: the 5 s batch timer could have fired first; the unit test covers the mechanism).
- Not verified: collector-down failure mode (API keeps serving, spans dropped); the `process.exit()` on flush timeout (no hung-collector run); the post-review changes live (owner's run was before them; the 4317 port change needs `up -d otel-collector`); flush on the worker's startup-failure path; Grafana UI (datasource used via API only); `--watch` restarts of `dev:otel`.

## 6.2 — Trace context through the outbox, manual worker spans

```
API  POST /v1/movies/:id/review ── tx: INSERT review_jobs + INSERT message_outbox(trace_context = traceparent[/tracestate])
                                                        │  (minutes may pass: relay poll, retries, broker down)
relay  outbox relay batch (root, links → each row) ─────┤
         └ context.with(restored row context) → publish movies.events (amqplib, child of the API span, injects headers)
consumer reviews.generate process (amqplib, extracts headers)
           └ review delivery (review.outcome) ─ review claim ─ review generate ─ review retry → publish (retry copy)
                                                                                         └ next delivery: same trace
```

| File | Role |
|---|---|
| `migrations/1795891243907_message_outbox_trace_context.sql` | `message_outbox.trace_context jsonb NULL` + `CHECK (trace_context IS NULL OR jsonb_typeof = 'object') NOT VALID`. Expand-only, catalog-only (no default → no rewrite); running app unaffected (explicit column lists); down = drop constraint + column (revert the code first) |
| `src/infrastructure/trace-context.ts` | `captureTraceContext()`: `propagation.inject(context.active())` → **whitelist** `traceparent` (≤ 55) + `tracestate` (≤ 512), NULL when there is nothing (tracing off). `restoreTraceContext(stored)`: same whitelist, `propagation.extract(ROOT_CONTEXT, …)`; malformed → `ROOT_CONTEXT` (new trace, message not failed). `@opentelemetry/api` only |
| `src/infrastructure/spans.ts` | `tracer` (`movies`) + `withSpan(name, options, fn, parent?)`: active span, exception recorded + ERROR on throw, always ends |
| `src/modules/reviews/review-jobs.repository.ts` | writes `trace_context` in the same INSERT as the outbox row (same transaction as the job) |
| `src/workers/outbox-relay.ts` | claim returns `trace_context`; each `publish` runs in `context.with(restoreTraceContext(row))`; `outbox relay batch` span only for a non-empty claim, `startTime` before the claim, parent `ROOT_CONTEXT`, links to the rows' contexts, attributes `outbox.claimed`, `outbox.publish.<result>`; post-claim logic moved to `relayClaimed()` |
| `src/workers/review-handler.ts` | `review delivery` (`review.outcome`), `review claim` (`review.job_id`, `review.claim.result`, `review.attempt`), `review generate` (`review.attempt`, `review.model`), `review retry` (`review.retry.queue/.failed_attempt/.reason/.published`) |
| `src/instrumentation.ts` | `instrumentation-amqplib` `consumeTimeoutMs: 150_000` (literal, keep > longest handler path) |
| `src/test/otel-test-context.ts` | tests only: `AsyncLocalStorage` context manager + traceparent/tracestate/baggage propagator on the api, `installTestTracing()` = global `TracerProvider` + `InMemorySpanExporter` (`sdk-trace`, direct dep) |

### Decisions

- **Column, not payload** (owner, 2026-11-27): the message contract `review.requested` v1 is unchanged; trace context is transport metadata.
- **Parent-child, not links, API → publish** (owner): one trace end to end, incl. retries. LAB: a publish delayed by minutes stretches the API trace; production often links instead.
- **No manual inject/extract on the broker side**: `instrumentation-amqplib` 0.71 parents its `publish` span on `context.active()` and injects it into the headers (`dist/amqplib.mjs:258-273`); the consumer extracts and runs the callback in `context.with(process span)` (`:135-180`). So the relay only has to set the active context.
- **Batch span is a root with links**: one batch carries messages of many traces; parenting it on one of them would be wrong, a span per empty poll would be noise (hence created after a non-empty claim, backdated).
- **Rows without `trace_context`** (older rows, tracing off in the API): their publish is a root span, not a child of the batch span — the batch belongs to no trace.

### Findings

- **The amqplib `process` span ends inside `ack`/`nack`** (`getAckPatch` → `endConsumerSpan`, `amqplib.mjs:102-114`) — before the handler knows its outcome. An attribute set on it afterwards is dropped silently. Hence the own `review delivery` span (review finding; the first test version ended the stand-in span after the handler and did not catch it).
- **`consumeTimeoutMs` defaults to 60 s** (`types.mjs:15`): a still-running `process` span is ended as ERROR "instrumentation timeout". Generation deadline is 90 s + retry publish 10 s + requeue pause 5 s → set to 150 s.
- **NodeSDK's default propagator is `tracecontext,baggage`**: without the whitelist, client-supplied `baggage` (up to ~8 KB, possibly PII) would be stored in `message_outbox` and forwarded to the broker.
- **The api's `TraceState` already drops a raw tracestate > 512 chars** (`tracestate-impl.mjs:52`); our cap is defense in depth for values read back from jsonb (a test of it could not distinguish the two — removed).
- **Retry copies need no code**: the retry publish runs inside the `process` span (ALS through `await`), so the instrumentation injects a fresh `traceparent` into the copy's new headers; TTL → DLX keeps headers → the next delivery continues the trace.
- Without a registered context manager, `context.with()` is a no-op (`active()` = ROOT) — unit tests need one (`otel-test-context.ts`).
- `recordException` stores message + stack: the same text as the logs (`err`) and `review_jobs.last_error`; upstream SDK messages not sanitized → 6.4.
- The claim's own pg spans stay separate roots on every poll → 6.4 (noise).

### Verification

- Assistant (2026-11-28): `npx tsc -p .` 0; unit 441/441 (excl. `src/routes`, `metrics-server.test.ts`). New tests: capture/restore (whitelist drops baggage, malformed → ROOT, caller context ignored, NULL without propagator); relay publishes each row in its own context, loop context not leaked, batch span root + links + attributes, no span for an empty claim; handler spans parented on `review delivery`, outcome on it while the stand-in `process` span ends on settle, ERROR + exception event, retry span, no movie/review text in attributes. Mutations caught: no restore in publish; batch span parented on the active context; capture without whitelist. `backend-reviewer` pass: no blockers; fixed: outcome on an ended span, baggage, `consumeTimeoutMs`, two test nits; not changed: rows without context stay root publishes.
- Owner (2026-11-28): `npm run test:integration` passed (before the review fixes; count not recorded; incl. jsonb round-trip through the claim, CHECK 23514, NULL column with tracing off); app DB migrated (not reported separately — implied: the relay claim selects the new column); live run `dev:otel` + `worker:otel` + review request → one trace in Tempo ("OK", no details recorded).
- Not verified: retry chain through the real broker (stub generator succeeds → no retry in the live run); `seq_scan` unchanged by the `NOT VALID` CHECK; integration tests after the review fixes; `src/routes` tests.

## 6.3 — `trace_id` / `span_id` in pino logs

| File | Role |
|---|---|
| `src/infrastructure/logger.ts` | `traceLogFields()` = pino `mixin`: `trace_id`, `span_id`, `trace_flags` of `trace.getActiveSpan()` (`@opentelemetry/api` only), `{}` outside a span / for an invalid context |
| `src/instrumentation.ts` | `instrumentation-pino` `disableLogCorrelation: true` (its identical mixin off); `disableLogSending` unchanged (6B) |
| `src/infrastructure/logger.test.ts` | mixin wired into `logger` (without SDK); fields in a span / none outside; child span under a remote parent; ended but still active span keeps its ids; unsampled → `"00"`; invalid context → `{}`; child logger keeps `requestId`; explicit field wins, one key in the line |

### Decisions

- **Own mixin instead of the instrumentation's** (owner, 2026-11-28): same keys and format, but no dependency on the ESM patching of pino (the instrumentation's mixin exists only when import-in-the-middle wraps `pino()`; it supports `pino <11` — after an upgrade correlation would vanish silently) and unit-testable without the SDK. The instrumentation stays for log sending in 6B.
- **`requestId` is not propagated to the worker** (owner, 2026-11-28): `trace_id` is the join key. API lines carry both (`x-request-id` → `trace_id` → worker lines); propagating `requestId` would need an outbox column or a message header (contract change) for no gain. 6.5 criterion adjusted accordingly.
- **Unsampled spans are logged** with `trace_flags` `"00"`: the id still correlates log lines across processes; the trace itself is not in Tempo (relevant for 10 % sampling in 6.5).

### Findings

- `instrumentation-pino` 0.70 mixin (`dist/instrumentation.mjs:78-90`): only inside a valid active span, keys `trace_id`/`span_id`/`trace_flags`; combined with an existing user mixin. Offline probe (console exporter, our `logger.ts`) before the change: fields present inside a span, absent outside, also on child loggers.
- **Explicit field wins, no duplicate key**: pino merges the call's object over the mixin result — `log.info({ trace_id: "x" })` writes one `trace_id: "x"`.
- **pino-http "request completed"** is logged on the first of `res` `finish` / `close` (`pino-http/logger.js:198-199`); `instrumentation-http` 0.300 binds `request`/`response` to the server span's context (`dist/http.mjs:284-285`; `:255-256` is the ignored-request branch with tracing suppressed), so that line should carry the server span's ids — also when the span has already ended (ids stay valid; unit-tested). Not verified live (sandbox: no local port binding).
- **6B invariant**: the instrumentation's log sending strips exactly `trace_id`/`span_id`/`trace_flags` from record attributes (`log-sending-utils.mjs:111`) and takes the trace context from `context.active()`; renaming our keys (e.g. ECS `trace.id`) would ship the ids again as plain attributes.
- Format: the instrumentation writes `` `0${flags.toString(16)}` `` (`instrumentation.mjs:88`), ours `padStart(2, "0")` — same for flags < 0x10.
- **Worker lines without `trace_id`** (expected, no active span): startup/shutdown, the cache-invalidation worker (no manual spans), relay errors before a non-empty claim (the batch span starts after the claim). Lines inside `review delivery` / `outbox relay batch` carry it.

### Verification

- Assistant (2026-11-28): `npx tsc -p .` 0; unit 450/450 (excl. `src/routes`, `metrics-server.test.ts`). Mutations caught (before the review fixes): mixin not wired (1 test), no validity check (1), no zero padding of `trace_flags` (3). `backend-reviewer` pass: no blockers; fixed: wrong `http.mjs` line reference (pointed at the ignored-request branch), `finish`/`close`, 6B key invariant documented, "identical format" wording, test for an ended-but-active span, comment on the wiring test; not changed: no supertest test of `req.log` (needs port binding; covered logically by the child-logger test). Offline probe after the change with SDK (`OTEL_TRACES_EXPORTER=console`): one `trace_id` per line inside a span, none outside; with our mixin removed → no `trace_id` (instrumentation's mixin really off); without SDK → no fields.
- Owner (pending): `dev:otel` + `worker:otel` + review request → the API "request completed" line and the worker `review delivery` lines carry the same `trace_id` as the trace in Tempo.
- Not verified: live log lines; `src/routes` tests.

## 6.4 — Span data safety, noise

All in `src/instrumentation.ts` (config only) + `isUntracedRequest()` exported for `src/instrumentation.test.ts`; `src/infrastructure/spans.ts` comment; regression probe `scripts/probe-span-safety.ts` (`node scripts/probe-span-safety.ts`, exit 0/1, no network/port; a script, not a Vitest test: under Vitest the loader hooks never patch express/pg and the checks would pass vacuously).

| Source | What goes into spans | Decision |
|---|---|---|
| pg | `db.query.text` = SQL with `$n` placeholders; bound values only with `enhancedDatabaseReporting` (`instrumentation-pg/dist/utils.mjs:99-109`) | `enhancedDatabaseReporting: false` pinned. SQL audit: every `${…}` inside SQL is a compile-time constant (column lists, `CREATED_AT_UTC_SQL`, `ASC`/`DESC`, `>`/`<` from the validated `sort`); values always `$n`. Caveat (review): the `exception` event is sanitized (`utils.mjs:206-208`), but `setStatus({ message })` takes the raw PG error text (`instrumentation.mjs:243,260,352`), which can quote an input value (`invalid input syntax for type uuid: "…"`). LAB: accepted — Zod validates input before SQL; production would sanitize in a `SpanProcessor` |
| redis | command name (`dbStatementSerializer`, 6.1) | unchanged |
| undici (Qdrant; Gemini stubbed → no requests) | `url.full`/`url.path`/`url.query` (no redaction, `undici.mjs:99-105`), server address, user agent; headers only with `headersToSpanAttributes` (not set) | keys travel in headers (`api-key` in `qdrant-client.js:50`, `x-goog-api-key` in `@google/genai`) → not captured; paths hold collection/model names only. LAB: a `QDRANT_URL` with userinfo would land in `url.full` |
| amqplib | `messaging.url` with the password replaced by `***` (`utils.mjs:12-13`), user name kept; on an unparsable URL `diag.error` logs it raw (only with `OTEL_LOG_LEVEL`) | unchanged, documented |
| http (incoming) | `url.path`, `url.query` (e.g. `limit=abc`), route, status; bodies never | unchanged; default query redaction list (`sig`, `Signature`, …) |
| express / router | `recordException` on a failing layer (`instrumentation-express/dist/instrumentation.mjs:142,164`) | **leak found**: V8's JSON `SyntaxError` can quote the body (`Unexpected token 'p', "password=hunter2" is not valid JSON`) → middleware layers ignored, `instrumentation-router` off (see Findings). `errorHandler` doesn't log malformed JSON, so logs were not affected. Still recorded: the request-handler span's exception when a route handler fails (Express 5 → `next(err)`, `instrumentation.mjs:132-145`) — `AppError` messages are fixed, PG/SDK messages are not (same caveat as `withSpan`) |
| own `withSpan` | exception message + stack | kept (owner, 2026-11-28): same text as the logs (`err`) and `review_jobs.last_error`; Gemini SDK messages unsanitized in all three channels, unverifiable without live calls → sanitize in one place when real Gemini calls are enabled |

Noise removed:

- **Scrapes and probes**: http `ignoreIncomingRequestHook` = `isUntracedRequest` (`/v1/metrics`, `/metrics`, `/healthz`, `/readyz`, path only). An ignored request runs with tracing suppressed (`http.mjs:252-258`), so the `/readyz` PG/Redis pings vanish too. LAB: a slow `/readyz` is visible only in metrics/logs. Non-canonical forms that Express still routes to the probes (`/healthz/`, `/HEALTHZ`, `//healthz`, absolute-form) are traced — noise only, pinned in the unit test.
- **Middleware spans**: express `ignoreLayers: [/^middleware - /]` (layer name, `utils.mjs:55-60`; `ignoreLayersType` would need the enum from the transitive `instrumentation-express`). Router and request-handler spans stay; the health router (mounted at the root) appears as `router - /healthz` in every request's trace.
- **Root traces per poll**: pg + redis `requireParentSpan: true` (relay claim, cache-invalidation worker, outbox backlog sampler, startup pings). LAB: the cache-invalidation worker (no manual spans) is no longer traced at all (owner, 2026-11-28: accepted; `outbox_*` metrics cover it; trace context from movie mutations doesn't reach it anyway); the relay claim's pg span is gone (it runs before the backdated batch span starts; its time is inside that span). Not covered: node-redis `connect` creates its span without the `requireParentSpan` check (`instrumentation-redis/dist/v4-v5/instrumentation.mjs:206-230`) → one `redis-connect` root trace per process start (from code, not observed).

### Findings

- **Express 5 is traced twice**: Express 5 is built on the `router` package, and `@opentelemetry/instrumentation-router` (part of auto-instrumentations) creates its own layer spans — 12 × `middleware - patched` (the express-wrapped handle) per request — and recorded the JSON `SyntaxError` with the body itself. `ignoreLayers` on express alone did not stop the leak; found by the offline probe, fixed with `instrumentation-router` `enabled: false`.
- **The server span ends on `response` `close`** (`http.mjs:289-292`), not `finish`: a fake socket that never closes leaves it unexported (probe artifact, fixed by destroying the socket after `finish`).
- **The console exporter writes after `shutdown()` resolves** (sdk-trace 3.0, observed 2026-12-01): a probe that exits right after `shutdownTracing()` sees no spans; the probe waits until the collected count stops changing.

### Verification

- Assistant (2026-11-28): `npx tsc -p .` 0; unit 462/462 (excl. `src/routes`, `metrics-server.test.ts`; new: 12 `isUntracedRequest` cases). Offline probe with SDK (console exporter, real `app.ts`, `server.emit("request")` on a fake socket, no port): `/healthz`, `/v1/metrics` → no spans; `POST /v1/movies` with `password=hunter2` → 400, no `exception` event, `hunter2` absent from the output (before disabling `instrumentation-router`: present in `exception.message` + stack); `GET /nope`, `GET /v1/movies?limit=abc` → server span + router/request-handler spans, no middleware spans. pg probe (`127.0.0.1:1`): query outside a span → no spans; inside → `pg-pool.connect`/`pg.connect` under the parent. Mutations caught by the probes: `requireParentSpan: false` (pg spans outside a span appear), no `ignoreIncomingRequestHook` (`/healthz`, `/v1/metrics` spans appear).
- `backend-reviewer` (2026-12-01): no blockers; option names, layer name format, `http.route` without `instrumentation-router`, node-redis 6 → `instrumentation-redis` key checked against the installed sources. Fixed: probe committed as `scripts/probe-span-safety.ts` (S1), pg status message + request-handler exception documented (C1, C2), comments (`errorHandler` never wrapped, `redis-connect`), non-canonical probe paths in the unit test. Not changed: `isUntracedRequest` not moved out of `instrumentation.ts` (test load time is not a problem).
- Assistant (2026-12-01): `node scripts/probe-span-safety.ts` → all 15 checks pass (exactly 3 traces: POST, GET, manual parent). Mutations, each caught: express `ignoreLayers` removed (body in span + exception event + middleware spans), `instrumentation-router` enabled (same 3), `ignoreIncomingRequestHook` removed (probe server spans, 5 traces), pg `requireParentSpan: false` (4 traces, parentless pg spans).
- Owner (pending): `dev:otel` + `worker:otel` + review request → in Tempo no `/v1/metrics`/`/metrics`/`/healthz`/`/readyz` traces, no root `pg.query`/`redis-*` traces from polls, no `middleware - *` spans, review trace still complete (API → relay batch → publish → process → review spans incl. their pg spans).
- Not verified: redis `requireParentSpan` (no probe; same mechanism as pg); pg query span attributes with real values (probe connection fails before the query span; relies on `utils.mjs:99-109`); undici spans of Qdrant live; `src/routes` tests.

## 6.5 — End-to-end verification, sampling

Plan approved by the owner 2026-12-01 (incl. `npm run verify:trace`).

**6.5a `scripts/verify-trace-e2e.ts`** (`npm run verify:trace`, `-- --unsampled`). Two real processes (`src/server.ts`, `src/worker.ts`) under `--import ./src/instrumentation.ts`, OTLP/HTTP **JSON** (`OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, supported by NodeSDK `utils.mjs:47`; ids hex-encoded, `otlp-transformer` `JSON_ENCODER`) into a receiver inside the script on :4319. Flow: `/readyz` → `POST /v1/movies` → `POST /v1/movies/:id/review` (202, `x-request-id`) → start the worker (`REVIEW_GENERATOR=stub`) → poll the job until `succeeded` → SIGTERM worker, then API (spans flushed by `shutdownTracing`) → checks. Resources: same guards as integration tests (`applyIntegrationEnv`: `*_test` DB, Redis db 15, vhost `movies_test`); ports 3100/3102/4319; leaves one movie + job in the test DB.

- Why not Vitest + in-memory exporter (the original 6.5 wording): the chain depends on auto-instrumentation (http server span, amqplib header inject/extract), which the loader hooks don't apply under Vitest (seen in 6.4) — the test would either pass vacuously or fake the propagation under test. The in-script receiver plays the in-memory exporter's role but behind the real OTLP exporter. Not the console exporter: it writes after `shutdown()` resolves (6.4 finding), so a process exit could cut spans.
- Sampled checks: the API `request completed` line with the response's `x-request-id` has `trace_id` T; the worker `Review generated` line for the job has T, no worker line has `requestId`; `trace_flags` `01` in both; exactly one root in T (API server span `POST …`); no span in T with a missing parent; worker spans in T: `publish <exchange>`, `<queue> process`, `review delivery`, `review claim`, `review generate`; `outbox relay batch` is its own root with a link to T; clean exit (code 0) of both processes.
- Unsampled (`parentbased_traceidratio`, ARG 0 in both processes): no span of T exported by either process; T with `trace_flags` `00` in both API and worker lines — the "don't sample" decision travels through the outbox and log correlation survives without a trace.
- Assistant (2026-12-01): `npx tsc -p .` 0; OTLP JSON shape checked offline against `JsonTraceSerializer` (hex ids, no `parentSpanId` on roots, OTLP kind = SDK kind + 1 → server = 2, links with `traceId`). Not run: needs local ports, PG/Redis/RabbitMQ (owner).
- Owner (2026-12-01): `npm run verify:trace` → all 15 checks pass (root `movies-api:POST /v1/movies/:id/review`, 0 orphans, all five worker spans in T, relay batch linked); `-- --unsampled` → all 9 pass (0 spans of T, `trace_flags` `00` in API and worker lines). Also the first live confirmation of 6.3: pino-http `request completed` and the worker's `Review generated` carry the same `trace_id`. Mutation (assistant edit, owner run): `captureTraceContext()` → `null` in the review POST transaction → 8 checks fail (worker `trace_id` ≠ T, all five worker spans and the relay link outside T; API side still passes); reverted, `git diff src/` empty.

**6.5b sampling overhead under k6** (owner, 2026-12-01; closed as is by the owner — "the result is what it is, move on"). Planned: `k6:cached` 800 req/s × 2 min, modes off / r0 / r10 / r100, two interleaved rounds, plus API CPU/RSS/EL lag and collector span counts. Done: one warm-up (30 s) + one measured run; the `RUN_LABEL` lost the mode (`otel--r800-`: shell variables not expanded), so **the tracing mode of the run is unknown**; no Prometheus values recorded.

| Run | p50 ms | p95 ms | p99 ms | max ms | failed | dropped |
|---|---|---|---|---|---|---|
| `2026-12-01T07-46-42-382Z-read-cached-otel--r800-.json` (mode unknown) | 0.55 | 1.05 | 3.17 | 71.94 | 0 | 0 |
| P2.1 reference, no tracing (`2026-11-23T09-33-52-153Z-read-cached-r800.json`) | 0.52 | 0.94 | 1.78 | 52.08 | 0 | 0 |

Not a measurement of tracing overhead: different day, single run, mode unknown, no same-session baseline (`baseline.md`: compare only same-rate runs on this laptop; noise between runs not quantified). Only safe statement: at 800 req/s the API stayed green (0 failed, 0 dropped). Overhead numbers (phase verification criterion) remain open; the hypotheses (r0 ≈ off, cost mostly CPU in r100, r10 closer to r0) are unverified. If repeated: export the variables or write the label literally (`-e RUN_LABEL=otel-r10-r800-a`). **6.5c tail sampling in the collector**: separate approval (infra).

## 6B — local Elasticsearch / Kibana

Plan approved by the owner 2026-12-01: 6B.0 discovery → 6B.1 shipping → 6B.2 mappings/retention → 6B.3 Kibana → 6B.4 drill + runbook → 6B.5 (optional) dual-export traces. Path A (SDK → OTLP → Collector → ES, decided 2026-11-27); path B (stdout → `filelog`) left for P9.

**P6 closed with open items (owner, 2026-12-01)** after 6B.2 step 3: step 4 (live check of the collector change), 6B.3, 6B.4 and the optional 6B.5 not done; full list in `docs/learning/phases.md` → Phase 6 "Open at closure".

### 6B.0 discovery (owner, 2026-12-01)

- ES 9.5.5, single node, `green`, `http.host: 0.0.0.0` (reachable from containers: `host.docker.internal:9200` → 401 without credentials). License `basic`, `active` (free tier, no expiry; nothing in 6B needs a paid feature).
- Templates: `logs-otel@template` (`logs-*.otel-*`, priority 120) composed of `logs@mappings`, `logs@settings`, `otel@mappings`, `otel@settings`, `logs-otel@mappings`, `semconv-resource-to-ecs@mappings`, `logs@custom`, `logs-otel@custom` (both absent → our hook for 6B.2), `ecs@mappings`. Also `logs.otel@stream` (ES 9 logs streams, pattern `logs.otel`) — not used. No `logs-*` data streams yet.
- Retention: `logs@settings` → ILM policy `logs` = hot rollover 30d / 50gb, **no delete phase** → own policy needed (6B.2).
- Certificate SANs: `localhost`, `127.0.0.1`, `::1`, the host name, LAN/link-local IPs — not `host.docker.internal` → `server_name_override: localhost`.
- API key `movies-otel-collector` (90d): `cluster: []`, `create_doc` + `auto_configure` on `logs-*.otel-*`; checked from the host: `_authenticate` → `api_key`, `GET /` → 403, write to `logs-keycheck.otel-default` → 201 (test stream to be deleted by the owner; the "other index → 403" check output was cut off). An earlier key the owner had put into `.env` was not an active key of `elastic` (`GET _security/api_key?owner=true` empty) → replaced.

### 6B.1 shipping (done 2026-12-01)

- Collector: exporter `elasticsearch/logs` (endpoint `https://host.docker.internal:9200`, `api_key: ${env:ES_API_KEY}`, `tls.ca_file` + `server_name_override: localhost`, `sending_queue.batch.flush_timeout: 1s`, retries 5 × 1–30 s), pipeline `logs: otlp → memory_limiter → batch → elasticsearch/logs`. Mapping mode `otel` (default) → `logs-generic.otel-default`. Exporter README 0.166: logs are **beta**; version detection (`GET /`) is best-effort and doesn't block startup — with our key it gets 403 (expect one warning).
- Compose: collector gets `extra_hosts` (host-access anchor), `ES_API_KEY` (required) and the CA bind mount from `ES_CA_CERT` (required path, not a secret); `env.example` documents both + the key request.
- App: `dev:otel` / `worker:otel` set `OTEL_LOGS_EXPORTER=otlp` (instrumentation-pino log sending turns on by itself: `disableLogSending` only while logs are `none`). `shutdownTracing()` now shuts down the global logger provider too (parallel, same 3 s cap; `logs.getLoggerProvider()` from `@opentelemetry/api`, no new dependency); flush warnings renamed "Telemetry flush …".
- Data shape (offline probe, console log exporter, real `logger.ts`): `req.headers.authorization` / `x-api-key` / `cookie` → `[REDACTED]` in the OTLP record (instrumentation-pino parses the already serialized, redacted line, `log-sending-utils.mjs:97`); record `traceId`/`spanId` = active span; no `trace_id`/`span_id`/`trace_flags` attributes (stripped by the instrumentation); outside a span no `traceId`; severity info → 9, warn → 13. Attributes duplicate `service`/`environment` from the pino `base` (resource has `service.name`) → decide in 6B.2.
- Assistant (2026-12-01): `npx tsc -p .` 0; unit 470/470 (4 new logger-provider tests in `tracing.test.ts`; mutation "logger provider not shut down" → 4 fail); `probe-span-safety` 15/15. Not run: collector config validation (no local `otelcol`).
- Owner live run (2026-12-01): collector recreated with the new config; `dev:otel` + `worker:otel` + movie create + review request. Data stream `logs-generic.otel-default` (ILM `logs`); `otelcol_exporter_sent_log_records` 35. Field types: `trace_id`/`span_id` `keyword`, `body.text` `match_only_text` (use `match_phrase`, not `term`). Correlation: `terms` on `trace_id` → trace `16ff48d7…` holds the API `request completed` (`POST /v1/movies/:id/review`) **and** the worker `Review generated` (`attributes.jobId`); `POST /v1/movies` is its own trace; `Outbox relay batch done` is in the relay batch's own root trace (link, 6.2); API `Redis connecting`/`Redis ready` carry a trace id — the `redis-connect` root span (6.4, now observed live). Collector log lines and `send_failed_log_records` not reported.
- Found for 6B.2: (1) **mapping explosion vector** — `attributes.req.query` / `req.params` / `req.headers` / `res.headers` are objects whose keys come from the client (`?a1=…&a2=…`, arbitrary header names) → one new field per key until `index.mapping.total_fields.limit` rejects documents → `flattened` for `attributes.req`/`attributes.res` (**refuted in 6B.2 step 0/1:** the built-in dynamic template already maps them as `flattened`); (2) every Prometheus scrape of `/v1/metrics` is an access-log line (~4/min per process; probes are already excluded from autoLogging) — exclude in `app.ts` (preferred) or drop in the collector; (3) `attributes.service`/`attributes.environment` duplicate the resource; (4) `@timestamp` arrives as an epoch-millis string (`"1796115008953.0"`), accepted and sortable.

### 6B.2 mappings, retention, noise (steps 0–1 done 2026-12-01; step 2 revised and approved; step 3 awaits approval)

- **Done (`0318b13`): scrapes out of the access log** (owner decision: in `app.ts`, not in the collector). `UNLOGGED_PATHS` = `/healthz`, `/readyz`, `/v1/metrics` in pino-http `autoLogging.ignore` (path only). Also removes them from stdout; scrape failures stay visible as Prometheus `up == 0`. Assistant (2026-12-01): offline check on the real `app.ts` (`server.emit("request")`, no port) — `/v1/metrics`, `/v1/metrics?x=1`, `/healthz` → 200 without access line, `/nope` → 404 with one; `npx tsc -p .` 0; unit 470/470. No unit test (inline predicate in `app.ts`).
- **Steps 0–1 results (owner, 2026-12-01)** — requests in `observability/elasticsearch/discovery.console`:
  - `attributes` (and `resource.attributes`, `scope.attributes`) is a `passthrough` object (priority 20/40/30, `dynamic: true`): dotted fields (`attributes.http.request.body.size`), reachable without the prefix.
  - Built-in dynamic template `complex_attributes` (`path_match` `attributes.*`, `resource.attributes.*`, `scope.attributes.*`, `match_mapping_type: object`) → **`flattened`**. `attributes.req` / `attributes.res` are `flattened`; 28 `attributes.*` fields in total. The mapping-explosion hypothesis from 6B.1 was **wrong**: client-keyed objects never create fields.
  - Effective index settings: `total_fields.limit` 1000 (default), `total_fields.ignore_dynamic_beyond_limit: true` (excess scalar fields → `_ignored`, documents not rejected — hypothesis confirmed by the setting, not by a demo), `ignore_malformed: true`, `ignore_above` 8191 (a `flattened` value longer than that is kept in `_source` but not searchable), ILM `logs`.
  - Demo: 300 query keys → HTTP **200** (not 400 as expected: the Zod query schema drops unknown keys — API contract, not changed); 2 documents found via keyed search `attributes.req.query.p300:1`; `attributes.req.query.*` adds no fields; `_ignored:*` → 0.
  - `GET _component_template/logs@settings,otel@settings` → 404 (not explained; 6B.0 saw both names in `composed_of` — at least one may be absent and skipped via `ignore_missing_component_templates`; not checked). Effective settings were read from the index instead.
  - Consequence: `res.statusCode` inside `flattened` is a keyword. `range` compares strings, which equals numeric order for 3-digit HTTP codes (`"500"`–`"599"`); `terms` aggregation works; numeric histograms/avg do not. Accepted as a LAB limitation (no app or mapping change). `attributes.responseTime` is a top-level typed attribute.
- Step 0 (owner, read-only, original plan): `GET _component_template/otel@mappings?filter_path=**.attributes` (is `attributes` a `passthrough` object — decides the mapping syntax), `GET _component_template/logs@settings,otel@settings?filter_path=**.settings` (field limit; `index.mapping.total_fields.ignore_dynamic_beyond_limit` → excess fields silently unindexed (`_ignored`) instead of rejected documents — hypothesis), `GET logs-generic.otel-default/_mapping/field/attributes.*?filter_path=**.full_name` (baseline field count).
- Step 1 (owner, demo before the fix): `curl "localhost:3000/v1/movies?$(seq -f 'p%g=1' -s '&' 1 300)"` (400, still access-logged with `req.query`) → field count / `GET logs-generic.otel-default/_search?q=_ignored:*&size=0`.
- **Step 2 revised (owner approved 2026-12-01): retention only**, `observability/elasticsearch/logs-setup.console`: pre-checks (`logs-otel@custom` in `composed_of`, component absent) → ILM `movies-logs` (hot rollover `max_age` 1d / `max_primary_shard_size` 1gb, delete `min_age` 7d after rollover) → `logs-otel@custom` with only `index.lifecycle.name: movies-logs` → `POST _index_template/_simulate/logs-otel@template` → `POST logs-generic.otel-default/_rollover` → `_ilm/explain`; optional: move the old backing index to `movies-logs`. Rollback in the file header. No `flattened` overrides (built-in already does it). **Run by the owner 2026-12-01:** `logs-otel@custom` was in `composed_of` and listed in `ignore_missing_component_templates` (its absence never broke anything) and absent before the PUT (404); policy stored with defaults (`hot.min_age 0ms`, `delete_searchable_snapshot: true`); simulate → `index.lifecycle.name: movies-logs` (`overlapping`: lower-priority `logs`, `logs-apm.*`, `logs-elasticsearch.querylog` templates — informational, priority 120 wins); rollover `000001` → `000002`; `_ilm/explain`: `000002` `movies-logs` / hot / `check-rollover-ready`, `000001` `movies-logs` / hot / `complete` (moved via the optional settings PUT) → deleted 7d after its rollover. Not verified: `otelcol_exporter_send_failed_log_records` after the rollover; an actual ILM delete (needs 7d or the ILM mechanics demo).
- Step 2 as originally proposed (superseded): ES objects in `observability/elasticsearch/logs-setup.console`, idempotent `PUT`s run by the owner in Dev Tools: ILM `movies-logs` (hot rollover 1d / 1gb, delete 7d; built-in `logs` has no delete phase); `logs-otel@custom`: `index.lifecycle.name: movies-logs` + `flattened` only for client-keyed objects (`attributes.req.headers`, `req.query`, `req.params`, `res.headers`) — `req.method`/`url`, `res.statusCode`, `responseTime` stay typed (a flattened `statusCode` would make `range` compare strings); `POST _index_template/_simulate_index/…` before applying; `POST <stream>/_rollover` to apply (existing backing index keeps `logs`).
- **Step 3 implemented (owner approved 2026-12-01, collector variant over app-side `OTEL_RESOURCE_ATTRIBUTES`):** logs pipeline `memory_limiter → resource/logs-dataset (data_stream.dataset=movies, upsert) → transform/logs-dedup → batch`. Exporter README 0.166: routing on `data_stream.dataset` (record > scope > resource), `.otel` always appended in `otel` mode → `logs-movies.otel-default`; `data_stream.*` written at the document root. Transform (`error_mode: ignore`): `environment` → resource `deployment.environment.name`, `service`/`environment` log attributes deleted (stdout keeps them). Assistant: YAML parses; OTTL not validated (no local `otelcol`). Owner to run: `validate`, recreate, new stream + ILM `movies-logs`, document shape, `trace_id` correlation, `send_failed` flat. Old stream `logs-generic.otel-default` stops receiving; its empty write index is likely never rolled over (hypothesis) → `DELETE _data_stream/…` later is an owner decision.
- Step 3 as originally proposed: (a) `data_stream.dataset=movies` → `logs-movies.otel-default` (own stream for data views/saved searches; exact attribute the exporter routes on to be checked); (b) `transform`: `environment` → resource `deployment.environment.name`, drop the duplicated `service`/`environment` log attributes (OTTL syntax for 0.166 to be checked). `req.remoteAddress`/`remotePort` kept (`LAB:` IP = personal data; production: shorter retention or masking).
- Step 4 revised: `_ilm/explain` → new write index on `movies-logs`; log records still arrive after the rollover (`otelcol_exporter_send_failed_log_records` flat); `trace_id` correlation repeated; optional ILM mechanics demo as below. The field-growth checks are already covered by steps 0–1.
- Step 4 as originally proposed: two different 300-key requests → no field growth, `_ignored` empty; `_ilm/explain` → `movies-logs`; `attributes.req.query.p1` searchable; `range` on `attributes.res.statusCode` numeric; `trace_id` correlation repeated. ILM mechanics demo with a temporary policy (`max_docs: 50`, delete `1m`) and `indices.lifecycle.poll_interval: 1m`, reverted afterwards.
- Trade-off: `logs-otel@custom` applies to every `logs-*.otel-*` stream in this cluster (documented extension point, fine for a lab cluster); alternative = own higher-priority template duplicating the built-in `composed_of` list (must follow ES upgrades). Failure modes: mappings apply only after rollover; a broken template can reject every record (`otelcol_exporter_send_failed_log_records`) → simulate first.

### Design notes (2026-11-28)

Owner's local install (not compose): Elasticsearch 9.5.5 (single node, `green`, TLS with `$ES_HOME/config/certs/http_ca.crt`, user `elastic`), Kibana 9.5.5. Shell aliases start them (`es-start`, `kibana-start`); a `cd` in an alias leaves the shell there — wrap in a subshell `( … )` (done by the owner 2026-11-28); quote URLs with `?` in zsh. Incident 2026-11-27: an `npm install` run in the Kibana directory (shell left there by the old alias) pruned the prebuilt `node_modules/@kbn/*` (`Cannot find module …/@kbn/cli/kibana/dist`); fixed by re-extracting the tarball and copying `config/` + `data/`. Kibana login authenticates against ES (`elastic` password lives in ES, reset with `bin/elasticsearch-reset-password -u elastic -i`).
Intended path: pino → OTLP logs → Collector (docker) → `elasticsearch` exporter → `https://host.docker.internal:9200`. TLS: mount the CA, `server_name_override: localhost` (certificate most likely issued for `localhost`; no `insecure_skip_verify`). Auth: API key limited to writing `logs-*` (`traces-*` if dual export), created by the owner, stored in `observability/.env` (never read by the assistant). ES 9 ships templates for OTel data → customise via `@custom` component templates + ILM. Production alternative: stdout → node agent (`filelog` / Fluent Bit), shown in P9.
