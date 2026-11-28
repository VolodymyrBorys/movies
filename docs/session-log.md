# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-11-28 (session 6) · P6.0 live run done, P6.1 Collector + Tempo committed

Branch `p6-tracing` (upstream set, pushed by the owner after `8deabd3`; `c4b55cf` not yet pushed). Commits this session: `8deabd3` P6.0 live spike results, `c4b55cf` P6.1. After `c4b55cf` only docs (this save) are uncommitted.

### Completed
- Owner's Kibana 9.5.5 repaired: an `npm install` run inside the Kibana dir (shell left there by the `cd` alias) had pruned `node_modules/@kbn/*`; re-extracted the tarball, copied `config/` + `data/`; aliases now `( cd … && … )`; `elastic` login fixed by the owner.
- 6.0 live run: HTTP/express/pg/redis spans in the API; amqplib propagates context publish → process by itself (`tracing.md` → 6.0). 6.2 scope adjusted accordingly.
- 6.1: OTel Collector 0.166 + Tempo 3.1.1 in compose, Grafana datasource, Prometheus job; OTLP via env (`npm run dev:otel` / `worker:otel`); `shutdownTracing`/`flushTracing` at the end of both shutdowns; resource without `process.command_args`/`process.owner`; OTLP metrics/logs and pino log sending off by default. `backend-reviewer` pass → 6 fixes before commit.

### Decisions (owner, 2026-11-28)
- Dual-export traces to ES too, as a 6B exercise (Tempo stays primary).
- `exporter-trace-otlp-proto` stays transitive (NodeSDK builds the exporter from env); `import-in-the-middle` is a direct dep.
- Image tags: newest stable on Docker Hub (collector 0.166.0, Tempo 3.1.1 monolithic, no Kafka).
- 6.2 plan postponed by the owner (not started).

### Verification
- Assistant: `npx tsc -p .` 0; unit 425/425 (excl. `src/routes`, `metrics-server.test.ts`); `tracing.test.ts` mutations caught (no `shutdown()`, no timeout race); offline probes (no `command_args`/`owner` in resource; pino: no multistream with logs off, `trace_id` kept); `promtool check config --syntax-only` OK. `docker compose` blocked in the sandbox.
- Owner: 6.0 runs 3–5 (run 3 `EADDRINUSE`, run 4 no outbox row — active job already existed, run 5 full chain); 6.1: `compose config`, `otelcol validate`, Tempo `/ready`, smoke span read back, `up{job="otel-collector"}`=1, review flow traces of both services in Tempo, collector accepted = sent = 1174, flush trace (`GET /v1/movies/:id` before Ctrl+C) present.
- Not verified: post-review fixes live (exit on flush timeout, pino `disableLogSending`, server flush budget, 4317 unpublished — needs `dc up -d otel-collector`); collector-down failure mode; worker startup-failure flush; Grafana UI; `dev:otel --watch` restarts.

### Known issues
- Stale active review job (queued/running) for an older movie version from earlier runs — not investigated.
- SDK export failures are silent without `OTEL_LOG_LEVEL`; Tempo search needs `start`/`end`; single-file bind mounts need `--force-recreate` after edits (all in `tracing.md` → 6.1 Findings / `CLAUDE.md`).
- Trace noise (empty outbox polls, `/metrics`, `/healthz`, express middleware spans) → 6.4.
- `register()` hooks every module (overhead not measured).
- Carried over: P5 open items (`messaging.md` → Summary → Open items: P5.4b reconciliation, P5.7 exercises, P5 live drills, re-queue P5.3 dead-lettered rows, double Gemini retry layers, `message_outbox` retention, `retryDelayMs` cap, `ReviewQueueBacklog` threshold, `FOR UPDATE` int-test mutation). Older: stale `[branch "p2-k6-baseline"]` in `.git/config`; remote branch deletions unconfirmed (`p5-rabbitmq`, `p2-k6-baseline`, `p7-prompt-delimiters`); local branches `p5-rabbitmq`, `p5-wrap-up`, stale local `master`; P5.1 up → down → up not reported; no mutation check of review `ON CONFLICT`; possible `shutdown()` bug under `npm run dev --watch`.

### Next steps
1. Owner: `git push`; `dc up -d otel-collector`; short re-run `npm run dev:otel` + `worker:otel` + review request → traces in Tempo (confirms post-review fixes).
2. Optional owner exercise: collector down (`dc stop otel-collector`, `OTEL_LOG_LEVEL=warn npm run dev:otel`) → API serves, export errors in console; `dc start otel-collector`.
3. 6.2 plan (owner postponed): `message_outbox.trace_context jsonb NULL` expand-only migration (SQL for approval first), write in the POST transaction, relay span claim → publish → mark with the stored context as parent; verify retry copies keep the context.
