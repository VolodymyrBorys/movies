# Tracing and centralized logging (P6) — progress

_Started 2026-11-27 · branch `p6-tracing` (from `master` `f37747f`) · Code is the source of truth. Plan, step checklist and owner decisions: `docs/learning/current-phase.md`._

## Status

| Step | State |
|---|---|
| 6.0 spike: SDK bootstrap, does ESM patching work | done: live run 2026-11-28 (owner) — HTTP/express/pg/redis spans in the API, amqplib publish → process in the worker; results committed `8deabd3` |
| 6.1 Collector + Tempo, OTLP, flush on shutdown | done 2026-11-28: traces of both processes in Tempo (owner); post-review fixes re-run live 2026-11-28 (owner, "OK", no details recorded); collector-down failure mode not exercised |
| 6.2 trace context through the outbox, manual worker spans | done 2026-11-28: one trace API → outbox → relay → consumer (owner live run) |
| 6.3 `trace_id`/`span_id` in pino | done 2026-11-28 (assistant: unit tests + offline probe); live check of API/worker log lines pending (owner) |
| 6.4–6.5, 6B | not started (see `current-phase.md`) |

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

## 6B — local Elasticsearch / Kibana (design notes, not started)

Owner's local install (not compose): Elasticsearch 9.5.5 (single node, `green`, TLS with `$ES_HOME/config/certs/http_ca.crt`, user `elastic`), Kibana 9.5.5. Shell aliases start them (`es-start`, `kibana-start`); a `cd` in an alias leaves the shell there — wrap in a subshell `( … )` (done by the owner 2026-11-28); quote URLs with `?` in zsh. Incident 2026-11-27: an `npm install` run in the Kibana directory (shell left there by the old alias) pruned the prebuilt `node_modules/@kbn/*` (`Cannot find module …/@kbn/cli/kibana/dist`); fixed by re-extracting the tarball and copying `config/` + `data/`. Kibana login authenticates against ES (`elastic` password lives in ES, reset with `bin/elasticsearch-reset-password -u elastic -i`).
Intended path: pino → OTLP logs → Collector (docker) → `elasticsearch` exporter → `https://host.docker.internal:9200`. TLS: mount the CA, `server_name_override: localhost` (certificate most likely issued for `localhost`; no `insecure_skip_verify`). Auth: API key limited to writing `logs-*` (`traces-*` if dual export), created by the owner, stored in `observability/.env` (never read by the assistant). ES 9 ships templates for OTel data → customise via `@custom` component templates + ILM. Production alternative: stdout → node agent (`filelog` / Fluent Bit), shown in P9.
