# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-01 (session 9, final save) · P6.4, P6.5a, 6B.0–6B.1 done; 6B.2 planned

Branch `p6-tracing`. Commits this session: `ba987e3` P6.4, `c5fbf1d` P6.5a, `bb3b969` mid-session save (archived to `docs/sessions/archive/2026-12.md`), `e46b265` 6B.1, `0318b13` 6B.2 part (`src/app.ts` scrape exclusion) + this save. All pushed (local `origin/p6-tracing` matches `0318b13`; checked 2026-12-01 without `git fetch`). Untracked: two k6 files in `docs/perf/runs/` (`2026-12-01T07-4*-read-cached-otel-*`, labels without mode) — owner to keep or delete.

### Completed
- 6.4 (`ba987e3`): `backend-reviewer` pass, regression probe `scripts/probe-span-safety.ts`, LAB caveats documented. `tracing.md` → 6.4.
- 6.5a (`c5fbf1d`): `npm run verify:trace` [`-- --unsampled`]. 6.5b: one k6 run, mode lost, closed as is. `tracing.md` → 6.5.
- 6B.0: ES discovery + least-privilege API key `movies-otel-collector`. 6B.1 (`e46b265`): collector `elasticsearch/logs` + logs pipeline, compose `ES_API_KEY`/`ES_CA_CERT`, `OTEL_LOGS_EXPORTER=otlp` in `:otel` scripts, logger provider flushed in `shutdownTracing`. `tracing.md` → 6B.0/6B.1.
- 6B.2: plan written (`tracing.md` → 6B.2); `/v1/metrics` removed from the pino-http access log in `app.ts` (uncommitted).

### Decisions (owner, 2026-12-01)
- `verify:trace` npm script; 6.5b closed without overhead numbers; 6B before 6.5c (6.5c optional).
- Logs path A (SDK → OTLP → Collector → ES); `filelog` agent for P9. API key `cluster: []`, `create_doc` + `auto_configure` on `logs-*.otel-*`.
- Scrapes out of the access log in `app.ts`, not in the collector.

### Verification
- Assistant: `npx tsc -p .` 0; unit 470/470 (excl. `src/routes`, `metrics-server.test.ts`); `probe-span-safety` 15/15 + 4 config mutations caught; logger-provider shutdown mutation → 4 tests fail; offline log probe (console exporter): headers `[REDACTED]`, record `traceId` = active span, no duplicate `trace_id` attributes; offline access-log check (`/v1/metrics`, `/healthz` silent, `/nope` logged).
- Owner: `verify:trace` sampled 15/15, unsampled 9/9, mutation (`trace_context` not written) → 8 fails; ES key checks (`_authenticate`, `GET /` 403, write 201), container → ES 401; 6B.1 live: `logs-generic.otel-default` (ILM `logs`), `otelcol_exporter_sent_log_records` 35, trace `16ff48d7…` holds API `request completed` + worker `Review generated`.
- Not verified: collector `validate` output / collector logs and `send_failed_log_records` (not reported in full); "write to another index → 403" (output cut off); `logs-keycheck.otel-default` deletion; 6.4 in Tempo; tracing overhead; `npm run test:integration` (not since 6.2 fixes); `src/routes` tests; `app.ts` change live.

### Known issues
- ~~Mapping explosion vector via client-keyed `attributes.req.*`/`res.*`~~ — refuted 2026-12-01 (6B.2 step 0/1): built-in dynamic template maps them as `flattened`. Retention: ILM `movies-logs` (delete 7d) applied 2026-12-01 (6B.2 step 2). `res.statusCode` is a keyword inside `flattened` (accepted, LAB).
- `redis-connect` root trace per process start (now observed in ES as `Redis connecting/ready` with a trace id).
- Duplicated `service`/`environment` log attributes; `req.remoteAddress` kept (IP = personal data, LAB).
- Carried over: SDK span/log drops silent without `OTEL_LOG_LEVEL`; unsanitized upstream messages in spans (LAB); `consumeTimeoutMs` literal; retry chain via real broker not verified live; `seq_scan` under `NOT VALID`; stale active review job; collector-down failure mode; `register()` hooks every module; P5 open items (`messaging.md`); git hygiene (stale `[branch "p2-k6-baseline"]`, local `p5-rabbitmq`/`p5-wrap-up`/stale `master`).

### Update 2026-12-01 (session 10, before a full save)
- 6B.2 steps 0–3 done (`5a0c321`, `c806dce`); P6 closed with open items by the owner → P7 is current. Open P6 items: `phases.md` → Phase 6 "Open at closure" (first: collector `validate` for `c806dce`). P7 needs two owner decisions before a plan (`current-phase.md`). The steps below are superseded where they conflict.

### Next steps
1. Owner: `git push`; decide on the two k6 files; `DELETE _data_stream/logs-keycheck.otel-default` if not done.
2. Owner: 6B.2 step 0 (three read-only Dev Tools requests) + step 1 (300-key demo) → send outputs; approve step 2 (ES objects) and step 3 (collector dataset + de-dup). Commands: `tracing.md` → 6B.2.
3. Assistant: write `observability/elasticsearch/logs-setup.console` (syntax per step 0), collector changes; commit with the `app.ts` change; owner verifies step 4.
4. Then 6B.3 Kibana views, 6B.4 drill + runbook, optional 6B.5; `CLAUDE.md` updates proposed in this save.
