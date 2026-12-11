# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-11 (session 32) · P2 closed; P6 collector config validated

Branch `p3-session-27-save` (pushed up to `16c9c59` at session start; `6bc1a23` and this save not pushed). Commits: `6bc1a23` P2 closed (P2.2c/P2.2d, P2.8 report). Uncommitted at save time: docs only (`tracing.md`, `phases.md`, `implementation-status.md`, `learning-roadmap.md`, `current-phase.md`, this file, archive).

### Completed
- P2.2c closed: 30 s `CLIENT PAUSE` mid-run at 1600 req/s — one ~101 ms timeout per stalled request (48 049 = `GET` deficit in `commandstats`), no second wave, no reconnect, 183 primary refills of a key that expired during the stall.
- P2.2d closed: 3 valid runs per condition at 1600; p95 within ±10% (a at −9.9%, between sessions); p99 varies ×1.5–1.7; one b-cold run invalid (16 dropped after a 157 ms event-loop stall), re-run once → valid.
- P2.8 report in `docs/perf/baseline.md` → "P2.8 report"; **P2 closed with open items** (section moved to `phases.md` → Phase 2; `current-phase.md` has no active phase; `CLAUDE.md` Current state updated with approval).
- `scripts/perf-window.ts`: output wording fixed — HTTP histogram buckets start at 5 ms (`metrics.ts:510`), not 100 ms (text only).
- P6 open item 1: collector config `c806dce` validated (`otelcol validate` exit 0) and found running since 07:59 UTC → risk retired; step 4 live check prepared, not run.

### Decisions
- Owner: P2.3 and P2.4 skipped, P2.6/P2.7 deferred; P2 closed with open items; alert thresholds unchanged after the baseline review.
- Owner: next task = P6 open item 1 (collector config), before choosing the next phase.
- No re-create of the collector needed: it already runs the validated config.

### Verification
- Assistant: `npx tsc -p .` clean (after the `perf-window.ts` text change); k6 summaries read with `jq`; P2.2c arithmetic cross-checked (`commandstats` vs raw `cache_requests_total` deltas); archive append checked with `cmp`.
- Owner: all k6 runs, `perf-window`, `query_range` raw counters, `commandstats`; `docker compose ps`/`inspect`/`logs` of the collector; `otelcol validate` → exit 0.
- **Not verified:** changed `perf-window` output not run (no Prometheus access); 6B.2 step 4 (log document shape, `trace_id` correlation, `send_failed`) — ES delivery since the 07:59 start not exercised; API logs during the P2.2c pause.

### Known issues
- Collector startup warning: ES info fetch timed out (`context deadline exceeded`), not the expected 403 — ES likely not up at 07:59 (hypothesis).
- P2 open items (`phases.md` → Phase 2): machine info in `baseline.md` not filled; b-cold event-loop stalls 36–157 ms unexplained; 146 Redis timeouts at the start of one P2.2c run; Redis-side p99 unknown; no saturation point on one laptop.
- Carried: `perf-window` under-counts edge events (use raw deltas); unidentified `movies-api:primary` PG sessions / node-redis connections; `max_slot_wal_keep_size = -1`; CI runs no migrations; `deploy.sh` would apply P3.2 expand+contract back to back; `*.tfplan` to delete (owner); P5–P11 open items. Sandbox: no docker, `~/.kube`, local ports; `.env*` unreadable (shell profile prints `.env.example: Operation not permitted` on every command).

### Next steps
1. Owner: 6B.2 step 4 — commands in `docs/progress/tracing.md` → 6B.2 "Step 4 commands" (`dev:otel` + `worker:otel`, one movie + review, Dev Tools queries, collector counters, Tempo trace, delete the test movie). Predictions: stream `logs-movies.otel-default` on ILM `movies-logs`; `attributes.service` 0 hits; `resource.attributes.deployment.environment.name` present; one trace with api + worker; old stream 0 new docs; `send_failed` flat.
2. Assistant: record step 4 in `tracing.md`, close P6 item 1 (`phases.md`, roadmap P6 cell, `implementation-status.md`, `CLAUDE.md` Current state "not yet validated" wording).
3. Owner: choose the next phase (P1 open items or P4.6 suggested); commit + push.
