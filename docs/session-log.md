# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-11 (session 30) · P2.2 plan, perf-window, P2.2a done, P2.2b in progress

Branch `p3-session-27-save` (not pushed): `4315a31` (perf-window + P2.2a to 400), `c502357` (P2.2a closed, k6 memory finding), save changes (this file, archive, P2.2b results + 2 run summaries, phase docs) — uncommitted at save time.

### Completed
- Session 29 owner items: `npm run test:integration` passed (owner; count not given); Prometheus reloaded (owner; `RedisRejectingWritesOOM` loaded — not confirmed via `/api/v1/rules`).
- P2 plan re-checked against code: since P3.6 a miss with Redis up reads the primary, so P2.2 split into a (cold/primary), b (Redis down/replica), c (stalled Redis), d (repeatability).
- `scripts/perf-window.ts`: server-side numbers for a k6 summary window (table row, k6 vs server counts, cache, pools, PG, Redis, event loop max, GC, heap).
- P2.2a: cold reads 50–1600 req/s green, no knee. 3000-VU runs invalid (k6 3.7 GB → swap → host-wide stalls every ~23 s).
- P2.2b: Redis unloaded → replica, cached pattern 800/1600 green (p99 1.5–1.7 ms).

### Decisions (why: `docs/perf/baseline.md` → P2.2)
- P2.2 measures the replica with `read-cached.ts` + Redis stopped (not `read-cold.ts`).
- VUs = rate × expected latency × 10–20; no climbing above 1600 req/s on this laptop.
- Proposed, to confirm: skip P2.4, defer P2.6/P2.7.

### Verification
- Assistant: `npx tsc -p .` clean; `npm run k6:typecheck` clean; all perf-window PromQL (16) pass `promtool check rules`; `--dry-run` on real summaries; error paths (non-JSON file, Prometheus unreachable → exit 1). Analysis of owner's `top`/CSV data.
- Owner: all k6 runs and `perf-window` outputs (summaries in `docs/perf/runs/2026-12-11T1*`); k6 vs server counts agree within 0.8%.
- **Not verified:** server columns for `read-cold-r1600-v600` (perf-window not run); swap ≈ 0 during the 600-VU run (only inferred from latency); k6 Go GC as the 23 s period; cause of the Redis-up tail (p99 ~10–14 ms today vs 1.6 ms in Nov); the 100 ms Redis timeout under load without host stalls.

### Known issues
- Redis-up path has an unexplained tail today (hypotheses: P4.3 client `rejectInFlight`/timer, or Redis server on this laptop).
- `docs/perf/runs/*read-cached-redis-down-r{800,1600}` at 13:28/13:31 are mislabelled (Redis was up; documented in `baseline.md`).
- Carried: unidentified `movies-api:primary` PG sessions / node-redis connections (kind pods?); `max_slot_wal_keep_size = -1`; CI runs no migrations; `deploy.sh` would apply P3.2 expand+contract back to back; P11 open items; `*.tfplan` to delete (owner); collector config `c806dce` not validated; P5–P10 open items. Sandbox: no docker, `~/.kube`, local ports; `.env*` unreadable.

### Next steps
1. Owner, P2.2b Redis-latency check (Redis up):
   `redis-cli CONFIG RESETSTAT`; `k6 run -e RATE=1600 -e DURATION=2m -e PRE_VUS=300 -e MAX_VUS=600 -e RUN_LABEL=redis-up-r1600 load/k6/read-cached.ts &`; `redis-cli --latency-history -i 10`; then `redis-cli INFO commandstats | grep -E 'cmdstat_(get|set):'`. Server fast → client side → propose an A/B against the pre-P4.3 client.
2. Owner, P2.2b cold pattern on the replica: `brew services stop redis && sleep 3 && ! redis-cli PING && k6 run -e RATE=1600 -e DURATION=2m -e COLD_CURSOR_PAGES=4000 -e PRE_VUS=300 -e MAX_VUS=600 -e RUN_LABEL=redis-down-r1600 load/k6/read-cold.ts; brew services start redis`; `perf-window` on both.
3. Owner: `node scripts/perf-window.ts docs/perf/runs/2026-12-11T13-24-03-645Z-read-cold-r1600-v600.json`; CPU model for the `baseline.md` header.
4. Assistant: record 1–3 in `baseline.md`, close P2.2b; then P2.2c (read `scripts/p4-redis-pause-drill.sh`, propose the run), P2.2d, P2.8.
5. Owner: push `p3-session-27-save`; confirm skip P2.4 / defer P2.6–P2.7.
