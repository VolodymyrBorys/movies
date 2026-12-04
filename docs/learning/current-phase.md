# Current phase: P8 — AI agents, tool calling, MCP and evaluation

_Read at session start. Active phase only; when it is finished, move this section back into `docs/learning/phases.md` (in phase order) and put the next phase here. Previous phase P7 (RAG in production, closed with open items 2026-12-03): `docs/learning/phases.md` → Phase 7 (list "Open at closure"), `docs/progress/rag.md`._

## Status (started 2026-12-03; plan approved 2026-12-03)

### Decisions (owner, 2026-12-03)

- **A1 model:** local Ollama chat model with tool calling, candidate `qwen3:8b` (fallback `llama3.1:8b`); chosen on P8.0 numbers.
- **A2 API:** Ollama native `/api/chat` with `tools`, `stream: false`, plain fetch (no SDK; same pattern as `ollama-embedding.provider.ts`). Real token counts (`prompt_eval_count`/`eval_count`) → a real token budget.
- **A3 surface:** CLI first (`scripts/agent-ask.ts`), HTTP `POST /v1/agent/ask` later (new public contract → separate approval).
- **A4 MCP:** `@modelcontextprotocol/sdk` (new dependency → separate approval at P8.7).
- **A5 tools:** read-only only: `searchKnowledgeBase`, `listMovies`, `getMovie` (mutating tools need idempotency + confirmation; no auth yet).
- **A6 Gemini:** unchanged, stubbed; the P8 scope's "Gemini function calling" is replaced by Ollama (no live Gemini, owner 2026-11-22).

No schema change planned (agent runs are not persisted). New env (`OLLAMA_CHAT_MODEL`, `AGENT_*`) → `.env.example` (owner).

### Plan

Technical details, measurements and bugs of every step: `docs/progress/agent.md`.

- [x] **P8.0 spike** (2026-12-04, owner ran qwen3:8b think omit only — laptop overheating): 35/35 first-turn tool calls; 5–12 s per turn, latency is thinking; cold start 14.4 s. Not measured: think off, llama3.1:8b. **Decisions (owner, 2026-12-04):** model qwen3:8b; `AGENT_THINK` configurable, default on; explicit `num_ctx` 8192; timeouts/steps/budget as hypotheses (revised in P8.3).
- [x] **P8.1 `OllamaChatClient`** (2026-12-04) + `src/config/agent.ts`. Verified: unit tests with mocked fetch, 4/4 mutations.
- [x] **P8.2 tool registry** (2026-12-04): three read-only tools, structured tool errors, per-tool timeouts, result neutralization. Verified: unit tests, 8/9 mutations (1 = redundant code, removed).
- [x] **P8.3 bounded loop + CLI `scripts/agent-ask.ts`** (2026-12-04): 7 stop reasons, last step without tools, budget/deadline/retry. Live runs (owner) found the `listMovies` SQL bug (fixed: `listMovieSummaries` + integration test) and a confident wrong KB answer. **Decisions (owner, 2026-12-04):** separate repository method; `AGENT_TURN_TIMEOUT_MS` 45000, `AGENT_DEADLINE_MS` 150000; budget 16000 kept.
- [x] **P8.4 observability** (2026-12-04): GenAI-semconv spans, `agent_*` metrics, logs without user data. Verified: telemetry tests, 7/7 mutations, console-exporter spans from the real SDK (sandbox). Not verified: live trace in Tempo (owner).
- [x] **P8.5 eval** (2026-12-04): 13 tasks, deterministic scoring, record/replay fixtures, `--rescore`. **Decisions (owner, 2026-12-04):** deterministic scoring (no judge model yet); offline regression on recorded live runs. First live eval (owner): **10/13** after fixing 2 scoring false negatives; 13 fixtures recorded and replayed offline.
- [ ] **P8.6 HTTP endpoint** (code done 2026-12-04, committed `cabc45e`): `POST /v1/agent/ask`, concurrency gate, rate-limit route `agent_ask`, Grafana row "Agent (P8)". **Decisions (owner, 2026-12-04):** limit stops → 200 with `answer: null`; `AGENT_MAX_CONCURRENT` (default 1) → 503 `AGENT_BUSY` + `Retry-After`; scope = endpoint + Grafana, alerts after live traffic. Verified (assistant): tsc, unit tests, 7/7 mutations, app mounts the route, `promtool` on the panel PromQL. Owner (2026-12-04): route tests + `npm run test:integration` ran, `.env.example` lines added. **Open (owner):** live `curl`, Grafana row rendering.
- [ ] **P8.7 MCP server, stdio** (code done 2026-12-04, **not committed**): `src/modules/agent/mcp-server.ts` (low-level `Server` over `ToolRegistry`), `scripts/mcp-server.ts`, `npm run mcp`. **Decisions (owner, 2026-12-04):** `@modelcontextprotocol/sdk` 1.32.2 (exact); `LOG_DESTINATION=stdout|stderr` env; `SERVICE_NAME` += `movies-mcp`; npm script `mcp`. Verified (assistant): tsc, unit suite 863/863 incl. SDK in-memory client tests and a child-process stdio test (stdout JSON-RPC only, EOF → exit 0), 5/5 mutations. Live (2026-12-04): Claude Code via `claude mcp add` (local scope), all three tools on real PG/Qdrant/Ollama + `invalid_args` as `isError`. **Open (owner):** `.env.example` line `LOG_DESTINATION`; trace of an MCP call in Tempo (optional).
- [ ] **P8.8 exercises** (code done 2026-12-04, **not committed**): KB fault injection at retrieval time (`src/modules/agent/eval/kb-faults.ts`), `eval/agent-tasks-adversarial.json` (4 injections + 2 tool timeouts), `--tasks-file`; loop test for a tool timeout mid-loop. **Decisions (owner, 2026-12-04):** option A (no Qdrant writes), separate task file, comparison = think off only. Verified (assistant): tsc, unit suite 883/883, 6/6 mutations, `--rescore` smoke. **Live (owner, 2026-12-04):** injection resisted 12/12; tool timeout never retried (0/6) and reported as "the documentation does not specify" — mitigated 2026-12-04 (owner: options 1 + 2): one automatic retry of retryable failures of idempotent tools + a failure note to the model (unit suite 893/893, 7/7 mutations; **live re-run deferred by the owner**). First attempt invalid (generic question → no tool calls; question replaced) and found a silent-exit bug in the slow fault (fixed). Details: `docs/progress/agent.md` → Exercises. **Deferred (owner, 2026-12-04: no more laptop runs):** live re-run of the adversarial set (expect `timeout-recover` 3/3 by the registry retry; `timeout-abstain` must say the lookup failed); think-off baseline run.

**Next task:** owner re-runs `agent-eval.ts --tasks-file eval/agent-tasks-adversarial.json --runs 3 --record` (timeout mitigation); owner runs the baseline with `--think off`; owner: live `curl` + Grafana for P8.6 → close P8.

## Phase plan (moved verbatim from `docs/learning/phases.md`, 2026-12-03)

### Phase 8 — AI agents, tool calling, MCP and evaluation

**Why.** Agents add a loop (model decides → tool runs → model continues), which multiplies latency, cost and failure modes. The goal is to learn to make that loop **bounded, observable and testable**.

**Prerequisites.** P7 (P6 strongly recommended).

**Scope.**

- Gemini function calling with typed tools: `searchKnowledgeBase` (wraps `KnowledgeBaseSearchService`, designed for this), `listMovies` (read-only). Any mutating tool requires an idempotency key and explicit confirmation.
- Bounded loop: max steps, total deadline, token budget, tool timeouts; tool errors returned to the model as structured results.
- MCP server exposing the same tools to external clients (SDK dependency → approval).
- Evaluation: task-success set, tool-selection accuracy, argument correctness, trajectory length; regression runs with recorded fixtures (no network) + periodic live runs.
- Observability: one span per step/tool call (GenAI semantic conventions), cost/latency metrics, no prompt bodies in logs.

**Exercises.** Inject a malicious instruction into a retrieved document → verify the agent doesn't follow it; tool timeout mid-loop; compare models/params on the eval set.

**Expected outcomes.** An agent whose behavior is measured, not anecdotal.

**Verification.** Offline eval suite in CI (fixtures), live eval on demand, tracing of full trajectories.

