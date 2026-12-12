# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-12 (session 33) · P6 item 1 closed; P1 open-items round closed; P5 live drills started

Branch `p3-session-27-save`. Commits: `9e5f10d` P6 item 1 (6B.2 step 4), `f3969cb` P1 inhibition + Watchdog + 503 fix, `c9a8728` P1 closure (owner pushed up to `f3969cb`; push of `c9a8728` asked, not confirmed). Uncommitted at save time: docs only (P5 drills plan in `current-phase.md`, roadmap pointer, this save, archive, `messaging.md` item 5).

### Completed
- P6 open item 1 closed: 6B.2 step 4 live (stream `logs-movies.otel-default` on ILM `movies-logs`, de-dup, API↔worker correlation in ES + Tempo) — `tracing.md` → "Step 4 results".
- Finding: kind cluster (worker + 2 api + canary) runs against host PG/RabbitMQ → 2 consumers per queue; rule added to `CLAUDE.md`.
- P1 round: P1.0 alert inventory, P1.1 inhibition rules (synthetic proof), P1.2 PG-stopped drill run 1 (partial) → 500 → 503 fix in `fromDatabaseError`, P1.3 Watchdog + `scripts/deadman.ts` (live: Alertmanager stopped → ALARM 55 s); P1 closed with open items (`phases.md` → Phase 1).
- P5 live drills chosen; plan D1–D5 in `current-phase.md`; no drill run yet.

### Decisions
- Owner: inhibition never targets user-facing symptoms; no `MoviesApiDown` rule (both assistant deviations approved).
- Owner: refused PG connections → 503 + `Retry-After`, lost connections → 503 without (API contract change approved).
- Owner: Watchdog via a local receiver (no SaaS); P1.2 run 2, P1.4, P1.5, Watchdog-with-Prometheus-stopped deferred (drill waits).
- Clean PG stop on this laptop: `launchctl bootout gui/$UID/<label>` + `pg_ctl stop -m fast` (launchd `keepalive`); label is now `sh.brew.postgresql@17`.

### Verification
- Assistant: `npx tsc -p .` exit 0 (checked with the real exit code — earlier runs piped through `tail` and hid TS1294; never pipe tsc again); `errors.test.ts` 13/13, `heartbeat-monitor.test.ts` 7/7; `promtool check rules` + `test rules` 8/8 files SUCCESS; `npm test` in the sandbox: 931 passed, 133 failed only on `listen EPERM`.
- Owner: full `npm test` green (incl. route tests); `amtool check-config` SUCCESS (4 inhibit rules, 2 receivers); synthetic inhibition; Watchdog `firing` in Prometheus; deadman drill; P1.2 run 1; P6 step 4 queries; push up to `f3969cb`.
- **Not verified:** 503 mapping against a stopped PG (live); real-outage inhibition; `HighErrorRatio`/SLO burn live; Watchdog with Prometheus stopped; pg error shape (`ECONNREFUSED` vs `AggregateError`) — log line never received.

### Known issues
- pg's code-less `Connection terminated unexpectedly` still → 500 (P1 open item 3).
- Startup API log lines carry a `trace_id` (`redis-connect` root trace) — `tracing.md`.
- Hypothesis: unidentified `movies-api:primary` PG sessions = kind api pods (check `pg_stat_activity.client_addr`).
- Carried: P2 open items (`phases.md` → Phase 2); `perf-window` edge under-counting; `max_slot_wal_keep_size = -1`; CI runs no migrations; `deploy.sh` P3.2 expand+contract back to back; `*.tfplan` to delete (owner); P5–P11 open items. Sandbox: no docker/kube/local ports/GitHub credentials; `.env*` unreadable.

### Next steps
1. Owner: `git push` (`c9a8728` + this save); stop kind before drills.
2. P5 D1 SIGTERM drain A/B — commands in `docs/progress/messaging.md` → P5.6 "Live exercise"; checklist in `current-phase.md`. Owner runs, assistant records in `messaging.md`.
3. Then D2 (worker stopped + superseded + real inhibition), D3 (broker stopped), D4 (kill -9 before ack), D5 optional DLQ; then close the round.
