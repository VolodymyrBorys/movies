# Current phase: P6 — Distributed tracing and centralized logging

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P5 (RabbitMQ): `docs/learning/phases.md` → Phase 5, `docs/progress/messaging.md`._

## Status (branch `p6-tracing`, from `master` `f37747f`)

Plan approved by the owner 2026-11-27 (details, findings, verification: `docs/progress/tracing.md`).

- [x] **6.0 spike.** `src/instrumentation.ts` (`node --import`, off unless `OTEL_TRACES_EXPORTER` is set; sync `module.registerHooks()` via `import-in-the-middle/register-hooks.mjs`) + `src/types/import-in-the-middle.d.ts`; committed on `p6-tracing`. Live run 2026-11-28 (owner): HTTP/express/pg/redis spans in the API; amqplib publish → process in one worker trace (amqplib propagates through headers itself). Findings: `tracing.md` → 6.0
- [x] 6.1 OTel Collector 0.166 + Tempo 3.1.1 in `observability/compose.yml`, Grafana datasource, Prometheus job `otel-collector`; OTLP via env (`npm run dev:otel` / `worker:otel`); `shutdownTracing` flush on shutdown; resource without `process.command_args` / `process.owner`; OTLP metrics/logs and pino log sending off by default; exit on flush timeout; direct dep `import-in-the-middle` (exporter stays transitive, owner 2026-11-28). Committed `c4b55cf`. Verified live 2026-11-28 (owner), post-review fixes re-run live the same day. Details `tracing.md` → 6.1
- [x] 6.2 context through the outbox: migration `message_outbox.trace_context jsonb NULL` (+ CHECK object `NOT VALID`), written in the POST transaction (whitelist `traceparent`/`tracestate`, no baggage); relay publishes in the restored context (amqplib instrumentation injects headers); retry copies keep the trace without code (retry publish runs inside the `process` span); manual spans `outbox relay batch` (root + links), `review delivery` / `claim` / `generate` / `retry`; amqplib `consumeTimeoutMs` 150 s. Unit + integration (owner) + live run (owner) 2026-11-28. Details `tracing.md` → 6.2
- [x] 6.3 `trace_id`/`span_id`/`trace_flags` in pino: own `mixin` (`traceLogFields`, `@opentelemetry/api` only) in `logger.ts`, `instrumentation-pino` `disableLogCorrelation` (owner, 2026-11-28: own mixin — testable, no dependency on ESM patching); `requestId` not propagated to the worker, `trace_id` is the join key (owner, 2026-11-28). Unit tests + offline probe 2026-11-28; live check done 2026-12-01 (owner: `verify:trace`, and in ES via 6B.1). Details `tracing.md` → 6.3
- [x] 6.4 span data safety + noise (config in `instrumentation.ts`): leak found and fixed — JSON `SyntaxError` with the request body in span events (express middleware layers ignored, `instrumentation-router` off: Express 5 was traced twice); probes/scrapes untraced (`isUntracedRequest`); pg/redis `requireParentSpan`; pg `enhancedDatabaseReporting: false` pinned; SQL audit clean; keys only in headers (not captured). Owner 2026-11-28: `withSpan` keeps exception messages (same as logs/`last_error`); cache-invalidation worker untraced (accepted). Unit + offline probes 2026-11-28; `backend-reviewer` 2026-12-01 (no blockers; probe committed as `scripts/probe-span-safety.ts`, catches 4 config mutations; pg status message / request-handler exception documented as LAB caveats); live check pending (owner). Details `tracing.md` → 6.4
- [ ] **6.5 — 6.5a done 2026-12-01 (owner run: sampled + unsampled pass, mutation caught); 6.5b: one k6 run, mode unknown, overhead not measured — closed as is (owner); 6.5c tail sampling not started — owner chose 6B first (2026-12-01), 6.5c stays an optional exercise (separate approval)** (`npm run verify:trace` [`-- --unsampled`]: two real processes, OTLP JSON into an in-script receiver instead of a Vitest in-memory exporter — auto-instrumentation doesn't apply under Vitest; details `tracing.md` → 6.5). Original wording: in-memory exporter test (one `trace_id` POST → outbox → publish → consume; `trace_id` in API and worker logs, `x-request-id` with it in the API log — `requestId` is not propagated, owner 2026-11-28); owner exercises: sampling 100% vs 10% under k6, tail sampling in the collector
- [ ] **6B — in progress; details `tracing.md` → 6B.** Plan approved 2026-12-01:
  - [x] 6B.0 discovery (ES 9.5.5 `basic`, `logs-otel@template`, ILM `logs` without delete, cert SANs, least-privilege API key)
  - [x] 6B.1 shipping (`e46b265`): logs in `logs-generic.otel-default`, API + worker lines correlated by `trace_id` (owner live run)
  - [ ] **6B.2 mappings/retention/noise — next.** Done: `/v1/metrics` out of the access log (`0318b13`); steps 0–1 (owner, 2026-12-01: `attributes.req`/`res` already `flattened` by the built-in template → no explosion, no mapping override needed). Step 2 run by the owner 2026-12-01 (`observability/elasticsearch/logs-setup.console`: ILM `movies-logs` + `logs-otel@custom`, retention only; both backing indices on `movies-logs`). Step 3 implemented, uncommitted (collector: dataset `movies` → `logs-movies.otel-default`, `service`/`environment` de-duplicated). Pending: owner verification of step 3 (step 4), `send_failed` check
  - [ ] 6B.3 Kibana data view, saved searches, error dashboard (ndjson export) · [ ] 6B.4 incident drill + runbook · [ ] 6B.5 (optional) dual-export traces
  - Original scope: centralized logs in the owner's local **Elasticsearch/Kibana 9.5.5** (native, not compose): pino → OTLP logs → Collector → `elasticsearch` exporter → `logs-*` data stream; TLS via mounted `http_ca.crt` + `server_name_override: localhost`; least-privilege API key in `observability/.env`; `@custom` mappings, ILM, saved searches, error dashboard. Separate plan after 6.3

Decisions (owner, 2026-11-27): backend **Tempo** (Grafana already present; exemplars; drill in one UI); **OTel Collector** between app and backends; trace context in a new **outbox column** (message contract unchanged); **parent-child** (one trace API → worker incl. retries; span links = production alternative); OTel packages used directly become direct deps; commits after 6.0, 6.1, 6.2, 6.3–6.5; logs backend = local ES/Kibana. Dual-export traces to ES as well (owner, 2026-11-28): yes, as a 6B exercise (Tempo stays the primary trace backend). Owner, 2026-12-01: `npm run verify:trace` script added; 6.5b closed without overhead numbers; 6B before 6.5c; log shipping path A (SDK → OTLP → Collector → ES; `filelog` agent left for P9); Prometheus scrapes removed from the access log in `app.ts` (not in the collector).

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-11-27)

### Phase 6 — Distributed tracing and centralized logging

**Why OpenTelemetry.** Once a request crosses API → PG/Redis → outbox → RabbitMQ → worker (and later RAG → Qdrant → Gemini), metrics say _that_ it is slow, traces say _where_. OTel is vendor-neutral; packages are already installed but not initialized.

**Why Elasticsearch/Kibana.** Full-text and structured search over logs across all processes, correlated by `requestId`/`trace_id`. Metrics and traces are sampled/aggregated; logs carry the specific error details.

**Prerequisites.** P1 and P5 — owner decision (2026-11-17): tracing and centralized logs start only after RabbitMQ exists; phases are done in order.

**Scope.**

- OTel SDK initialized before app imports (`--import`), auto-instrumentation for http/express/pg/redis; manual spans for outbox claim, cache lookup, RAG stages.
- Context propagation through RabbitMQ message headers (manual inject/extract) — the key learning point.
- OTel Collector → tracing backend (Jaeger or Tempo; choose at phase start). Sampling strategy (head vs tail).
- `trace_id`/`span_id` in pino logs (`@opentelemetry/instrumentation-pino`, already installed).
- Log shipping: stdout → Fluent Bit or OTel Collector → Elasticsearch; index template with explicit mappings (avoid mapping explosion), ILM retention.
- Kibana: Discover saved searches, error dashboard.

**Exercises.**

- Incident drill: alert fires (P1) → Grafana → exemplar/trace → logs in Kibana by `trace_id` → root cause. Write it up as a runbook.
- Measure tracing overhead under load (P2 scenario) with sampling 100% vs 10%.
- Verify no secrets, prompts or document bodies appear in logs/spans.

**Expected outcomes.** One trace spans API → broker → worker; every log line is searchable and correlatable.

**Verification.** Automated check that a request's `x-request-id` and `trace_id` appear in logs of both API and worker; overhead numbers recorded.
