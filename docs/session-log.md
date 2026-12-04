# Session checkpoint

Last session only; rewritten on each save. Previous checkpoints: `docs/sessions/archive/` (history, not read at session start).
"owner" = verified by the repository owner outside the assistant sandbox. Plan: `docs/learning-roadmap.md`, active phase: `docs/learning/current-phase.md`; per-topic details: `docs/progress/`.

## 2026-12-04 (session 17) · P8.0–P8.5 done, P8.6 HTTP endpoint coded (uncommitted)

Branch `p7-rag`. Commits: `dd1b3f0` (P8.0 plan + spike script), `a49554a` (P8.1 client + spike report), `14b644d` (P8.2 registry/tools), `e377711` (P8.3 loop + CLI), `6fc3ccc` (P8.3 fix: `listMovieSummaries`, timeouts), `69fd771` (P8.4 telemetry), `c977824` (P8.5 eval + 13 fixtures + live report). **Not committed:** P8.6 code + this save. **Not pushed:** `c633a75` … `c977824` (8 commits).

### Completed
- Session start: checkpoint was session 16; P7 closure (`c633a75`) and the P8 start existed only in git/uncommitted docs — reconciled.
- P8.0 spike (owner run): qwen3:8b 35/35 first-turn tool calls, 5–12 s per turn (thinking).
- P8.1 `OllamaChatClient`, P8.2 tool registry + 3 read-only tools, P8.3 bounded loop + `scripts/agent-ask.ts`, P8.4 spans/metrics/logs, P8.5 eval (`eval/agent-tasks.json`, `scripts/agent-eval.ts` with `--record`/`--rescore`, fixture replay in `npm test`).
- Live runs (owner) found: `listMovies` SQL bug (API list returns id/status/version only) → fixed; confident wrong KB answer (rate limiting not in the frozen corpus) → eval task; 2 scoring false negatives in the first eval → markers fixed, 2 fixtures rescored. First eval: **10/13**.
- P8.6 (code): `POST /v1/agent/ask`, `ConcurrencyGate` (503 `AGENT_BUSY`), rate-limit route `agent_ask`, Grafana row "Agent (P8)". Details: `docs/progress/agent.md` (new).
- Mojibake (double-encoded `→`/`—`) in the P8.5 entry of `current-phase.md` committed in `c977824` — repaired in the working tree (45 runs); cause: `perl -CSD` with non-ASCII literals in the script.

### Decisions
- Owner: qwen3:8b, think on by default; explicit `num_ctx` 8192; timeouts 45 s per turn / 150 s per run; budget 16000; separate repository method for agent list reads; deterministic eval scoring; offline regression on recorded live runs; HTTP: limit stops = 200 + `answer: null`, concurrency gate default 1, endpoint + Grafana now, alerts after live traffic.
- Assistant: stop reasons `model_error`/`context_exhausted` added; last step offers no tools; one retry per run; ERROR spans only for our failures; injected logger; unknown tool names → `unknown` label; P8.6 config read at import (fail-fast). Why: `docs/progress/agent.md`.

### Verification
- Assistant: `npx tsc -p .` 0; unit suite (excl. `src/routes/**`, `metrics-server.test.ts`) **851/851** (+1 skipped placeholder); mutation checks per step all caught except 1 redundant-code survivor (removed); 13 recorded fixtures replay to their verdicts; CLI smokes in the sandbox with unreachable Ollama (`model_error`, clean exit); console-exporter spans from the real SDK; `app.ts` mounts `POST /agent/ask`; bad `AGENT_MAX_CONCURRENT` fails at import; `promtool check rules` on the 12 panel exprs.
- Owner: spike run; 3 `agent-ask` live runs (2 outputs pasted); live eval with `--record` (13 tasks).
- **Not verified:** `agent-tools.int.test.ts` and `npm run test:integration` (owner, not reported); `src/routes/agent.test.ts` (supertest, port binding blocked in the sandbox — `rag.test.ts` fails the same way); any live `POST /v1/agent/ask`; Grafana row rendering; live trace in Tempo; think off, llama3.1:8b, run-to-run variance.

### Known issues
- `c977824` contains the mojibake line (fixed in the working tree; lands with the next commit).
- Regex scoring brittle; frozen corpus older than the code; `OLLAMA_URL` without `QDRANT_URL` fails `rag.ts` at import; movie tool queries not cancelled on timeout; gate per process (list: `docs/progress/agent.md` → Known issues).
- `.env.example` (owner): add `OLLAMA_CHAT_MODEL`, `AGENT_THINK`, `AGENT_TURN_TIMEOUT_MS=45000`, `AGENT_NUM_CTX`, `AGENT_DEADLINE_MS=150000`, `AGENT_MAX_STEPS`, `AGENT_TOKEN_BUDGET`, `AGENT_MAX_CONCURRENT`, `RATE_LIMIT_AGENT_ASK_PER_IP_PER_MIN`, `RATE_LIMIT_AGENT_ASK_GLOBAL_PER_MIN`.
- Untracked `docs/perf/runs/2026-12-03T16-28-52-066Z-rag-answer-storm.json` (P7.6 storm drill?) — owner decides: record in `docs/perf/baseline.md` or delete.
- Carried over: `minScore` 0.65 hypothesis; golden set not reviewed; **collector config `c806dce` not validated**; P6/P7 open items; `p6-tracing` not merged to `master`; P5/P7.6 live drills deferred; Ollama contention re-run pending.

### Next steps
1. Owner: review P8.6 + docs, then ask the assistant to commit (one commit: P8.6 code + mojibake fix + this save); `git push`.
2. Owner: `npx vitest run src/routes/agent.test.ts`; `npm run test:integration`; `npm run dev` + `curl -s -X POST localhost:3000/v1/agent/ask -H 'content-type: application/json' -d '{"question":"Show the 3 newest movies."}'`; `docker compose -f observability/compose.yml --env-file observability/.env up -d --force-recreate grafana` → check the "Agent (P8)" row.
3. Then P8.7 MCP server (stdio): approve `@modelcontextprotocol/sdk` first.
4. Owner, before any collector restart: `docker compose -f observability/compose.yml --env-file observability/.env run --rm otel-collector validate --config=/etc/otelcol/config.yaml`.
