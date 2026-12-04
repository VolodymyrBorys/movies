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

- [ ] **P8.0 spike** — `scripts/agent-spike.ts` (2026-12-03, written; `tsc` + scratch checks of scoring/request shape with a fake fetch by the assistant; **run: owner**): first turn only, tools declared (Zod 4 `toJSONSchema`), never executed; 7 cases (2 knowledge base incl. one in Ukrainian, 2 `listMovies` with `limit`/`sort` predicates, `getMovie` by id, 2 no-tool); outcomes `correct|wrong_args|invalid_args|wrong_tool|missed_tool|unneeded_tool|error`; latency (warm-up = cold start, reported separately), tokens, tok/s; report `docs/eval/runs/<ts>-agent-spike-<label>.json`. Owner runs: `ollama pull qwen3:8b` (+ `llama3.1:8b`), then `node --env-file-if-exists=.env scripts/agent-spike.ts --model qwen3:8b --runs 5` with `--think omit` and `--think off`, and the same for `llama3.1:8b`. Decide: model, think mode, per-turn timeout and agent deadline (P8.3). Unverified assumptions: Ollama returns `tool_calls[].function.arguments` as an object (string parsed defensively); `think: false` accepted by non-thinking models (if not, use `--think omit`).
- [ ] P8.1 `OllamaChatClient` — timeout, abort, typed errors (`retryable`), `tool_calls` parsing, token counts; unit tests with mocked fetch.
- [ ] P8.2 tool registry — Zod schema = JSON Schema + argument validation; tool results are untrusted data (`neutralizeDelimiters`).
- [ ] P8.3 bounded loop — max steps, total deadline, token budget, per-tool timeouts; tool errors/invalid args returned to the model as structured results; `stopReason` `answered|max_steps|budget|deadline|cancelled`; CLI `scripts/agent-ask.ts`.
- [ ] P8.4 observability — GenAI semconv spans `invoke_agent` → `chat` / `execute_tool` (no prompt bodies); metrics `agent_runs_total{stop_reason}`, `agent_tool_calls_total{tool,outcome}`, steps, tokens.
- [ ] P8.5 eval — task set (expected tool/args/answer facts), task success, tool-selection accuracy, argument correctness, trajectory length; recorded fixtures offline in `npm test` + live `scripts/agent-eval.ts` (owner).
- [ ] P8.6 HTTP endpoint (approval) — Zod, `rateLimit`, deadline, AbortSignal.
- [ ] P8.7 MCP server, stdio (dependency approval).
- [ ] P8.8 exercises — malicious instruction in an eval-corpus document (not the live collection); tool timeout mid-loop; compare two models on the eval set.

**Next task:** owner runs the P8.0 spike (commands above) → assistant analyses the reports → model/think/deadline decision → P8.1.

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

