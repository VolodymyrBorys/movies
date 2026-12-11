# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-11 (session 31) · P2.2b closed, P2.2c in progress

Branch `p3-session-27-save` (not pushed), on top of `aba8acb`. Uncommitted at save time: `load/k6/read-cached.ts` (body check), `docs/perf/baseline.md`, `docs/learning/current-phase.md`, this file, archive, 6 run summaries `docs/perf/runs/2026-12-11T18-*`/`T19-*`.

### Completed
- P2.2a r1600 (600 VUs): server side recorded (miss = all on the primary, pools never waited, EL lag max 28.1 ms).
- P2.2b closed (owner): cold pattern on the replica at 1600 green twice (p95 0.49/0.53, p99 5.8/9.9 ms, read pool never waited).
- P2.2c started: `CLIENT PAUSE ALL` 3 s and ~24 s at 1600 req/s — every stalled request ~101 ms from the replica, 200, 0 wrong bodies (336k checked), no reconnect; Redis-side latency with Redis up (max 4–29 ms per 5 s window, 0 false timeouts).
- `load/k6/read-cached.ts`: second check "body is a page of 20" (reported as `checks`, not a threshold).

### Decisions (details: `docs/perf/baseline.md` → P2.2b, P2.2c)
- P2.2b closed with the Redis-side latency check moved into P2.2c (owner).
- P2.2c plan approved (owner): `read-cached.ts` at 1600 + `CLIENT PAUSE` 3 s / 30 s ALL; WRITE mode and limiter out of scope.
- Body check added to `read-cached.ts` (owner approved the plan that proposed it).

### Verification
- Assistant: `npm run k6:typecheck` clean, `k6 inspect load/k6/read-cached.ts` parses; summaries read with `jq`; read `@redis/client` 6.4 `commands-queue.js` (`#rejectInFlight` keeps written commands for positional reply matching) and `index.js:739-750` (`pingInterval` failure → `error` only, no reconnect).
- Owner: all k6 runs, `perf-window` outputs, `redis-cli --latency-history`/`commandstats`, Prometheus `query_range` raw counters.
- **Not verified:** recovery under load after a long stall (30 s pause started ~60 s late, outlasted k6); Redis p99 (latency-history gives only max/avg); cause of the event loop lag max 64 ms in the 30 s run (error-log flood is a hypothesis); API logs during the pause not checked.

### Known issues
- `perf-window` under-counts events at the window edge (`increase()` extrapolation: 21 551 vs 38 618 raw) — use raw counter deltas for edge events.
- `docs/perf/runs/…18-54-42-937Z-read-cached-pause3s-r1600.json`: aborted run (58 s of 90 s, no pause effect, not reported by the owner) — ignore.
- `docs/perf/runs/…13-28/13-31 read-cached-redis-down-*` mislabelled (Redis was up; documented).
- `baseline.md` header status line still says "P2.2b in progress" (lines 3–4) — update at P2.8.
- Carried: unidentified `movies-api:primary` PG sessions / node-redis connections; `max_slot_wal_keep_size = -1`; CI runs no migrations; `deploy.sh` would apply P3.2 expand+contract back to back; `*.tfplan` to delete (owner); collector config `c806dce` not validated; P5–P11 open items. Sandbox: no docker, `~/.kube`, local ports; `.env*` unreadable.

### Next steps
1. Owner, P2.2c 30 s pause mid-run (pause fired from the same shell):
   `redis-cli CONFIG RESETSTAT; ( sleep 45; date -u +%T; redis-cli CLIENT PAUSE 30000 ALL ) & k6 run -e RATE=1600 -e DURATION=2m -e PRE_VUS=300 -e MAX_VUS=600 -e RUN_LABEL=pause30s-mid-r1600 load/k6/read-cached.ts; redis-cli INFO commandstats | grep -E 'cmdstat_(get|set):'` + `redis-cli --latency-history -i 5` in another terminal; then `perf-window` and the `cache_requests_total` `query_range` (step 5s, pause −50 s … +80 s).
   Predictions: after unpause a short second wave of timeouts possible (≈ 48k stale replies to drain on one connection), max < 250 ms, misses ≤ 2, checks 100%.
2. Assistant: record it in `baseline.md`, close P2.2c; move durable findings (timeout under load, positional discard, no alert for short stalls) to `docs/progress/redis.md` and P4 open item 3 in `phases.md`.
3. P2.2d repeatability (2 more runs at 1600 for a and b), then P2.8 report.
4. Owner: commit + push; confirm skip P2.4 / defer P2.6–P2.7.
