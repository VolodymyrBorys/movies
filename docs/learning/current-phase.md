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

- [x] **P8.0 spike** (done 2026-12-04; owner ran `qwen3:8b --think omit` only — laptop overheating; report `docs/eval/runs/2026-12-04T07-57-45-091Z-agent-spike-qwen3_8b.json`): **35/35 correct** (5/5 per case, 0 multiple calls; UUID copied exactly 5/5; the Ukrainian KB question was translated to English in 4/5 queries). Latency is thinking: 132–328 output tokens per turn with empty `content` (tool call itself ≈ 20 tokens; thinking length not recorded by the script — inference), ≈ 28 tok/s → wall p50 8.4 s, p95 11.8 s, max 12.0 s; cold start 14.4 s (load 5.6 s); thermal throttling may inflate the tail. Not measured: `--think off`, `llama3.1:8b` (→ P8.8), second turn with tool results. **Decisions (owner, 2026-12-04):** model `qwen3:8b`; `AGENT_THINK` configurable, default `on` (only measured mode; `off` compared in P8.5); per-turn timeout 30 s; agent deadline 90 s, `maxSteps` 4 (hypotheses until P8.3); token budget sized in P8.3; explicit `num_ctx` 8192 (Ollama can drop the prompt start silently). Original spike plan: `scripts/agent-spike.ts` (2026-12-03, written; `tsc` + scratch checks of scoring/request shape with a fake fetch by the assistant; **run: owner**): first turn only, tools declared (Zod 4 `toJSONSchema`), never executed; 7 cases (2 knowledge base incl. one in Ukrainian, 2 `listMovies` with `limit`/`sort` predicates, `getMovie` by id, 2 no-tool); outcomes `correct|wrong_args|invalid_args|wrong_tool|missed_tool|unneeded_tool|error`; latency (warm-up = cold start, reported separately), tokens, tok/s; report `docs/eval/runs/<ts>-agent-spike-<label>.json`. Owner runs: `ollama pull qwen3:8b` (+ `llama3.1:8b`), then `node --env-file-if-exists=.env scripts/agent-spike.ts --model qwen3:8b --runs 5` with `--think omit` and `--think off`, and the same for `llama3.1:8b`. Decide: model, think mode, per-turn timeout and agent deadline (P8.3). Unverified assumptions: Ollama returns `tool_calls[].function.arguments` as an object (string parsed defensively); `think: false` accepted by non-thinking models (if not, use `--think omit`).
- [x] P8.1 `OllamaChatClient` (2026-12-04) — `src/modules/agent/ollama-chat-client.ts`: one `/api/chat` call, no retry (the loop decides); per-turn timeout + caller signal (`AbortSignal.any`), caller cancellation rethrown as is; `AgentModelError` (`agent.errors.ts`, `kind` `http|timeout|unavailable|invalid_response`, `retryable`); response validated with Zod; `tool_calls[].function.arguments` object or JSON string (unparseable → `ok: false`, raw text dropped); `truncated` (`done_reason: "length"`), `contextSaturated` (prompt + output ≥ `num_ctx`, LAB heuristic), `thinkingLength` (thinking text dropped), token counts nullable (Ollama omits `prompt_eval_count` for a cached prompt). Config `src/config/agent.ts` (`loadAgentConfig`, no import-time singleton): `OLLAMA_URL`, `OLLAMA_CHAT_MODEL`, `AGENT_THINK`, `AGENT_TURN_TIMEOUT_MS`, `AGENT_NUM_CTX`. Verified: 26 client + 8 config unit tests (mocked fetch), 4/4 mutations caught. Not verified: against a live Ollama (CLI in P8.3); `tool_name` on tool messages and `thinking` field assumed from Ollama API docs.
- [x] P8.2 tool registry (2026-12-04) — `src/modules/agent/tool-registry.ts`: `defineTool` (one Zod schema → JSON Schema with `io: "input"`, so defaulted args are optional, + validation), `ToolRegistry.execute` never throws for tool problems: `unknown_tool` (name not echoed), `invalid_args` (unparseable or Zod issues, bounded), `timeout` (per-tool, also for a tool that ignores its signal; late rejection handled), `error` (`ToolError` code/message/retryable for the model; any other error → `internal_error` "Tool failed", original kept in `execution.error` for logs), `result_too_large` (cap 8000 chars, no truncated JSON); only the caller's cancellation is rethrown (`signal.reason`). Results: JSON `{ok,result|error}` → `neutralizeToolResult` (`tool-result-safety.ts`: our prompt tags + qwen3 template tags `tool_response|tool_call|think` + `<|` special tokens; LAB: breakout only, not injection; special-token parsing of content assumed, not verified). Tools `agent-tools.ts` (`createAgentTools(deps)`, injected services, no import side effects): `searchKnowledgeBase` (4 chunks / 4000 chars, passages with source metadata, RAG errors → `upstream_unavailable|not_configured`, 5 s), `listMovies` (limit 1–20 default 10, sort default desc, first page only, page shape validated — cache returns untyped JSON, 2 s), `getMovie` (UUID, `found`, description cut at 500, 2 s). Timeouts and KB budget are hypotheses. Verified: 41 new unit tests (fakes, no network); 9 mutations: 8 caught, 1 survived = redundant code (removed). Not verified: tools against live PG/Redis/Qdrant (CLI in P8.3); movie queries are not cancelled on timeout (service takes no signal; `// LAB`).
- [ ] P8.3 bounded loop (code done 2026-12-04, live run: owner) — `src/modules/agent/agent-loop.ts` `runAgent`: stop reasons `answered|max_steps|budget|deadline|cancelled|model_error|context_exhausted` (last two added: a failed model call and a cut/overflowing turn must not look like an answer); the last step is offered no tools (forces an answer; `max_steps` = model asked for tools anyway); token budget = Σ Ollama `prompt_eval_count + eval_count`, checked before each call (one call may overshoot, bounded by `num_ctx`; null counts → `turnsWithoutCounts`, total is a lower bound); deadline signal ⊕ caller signal (caller wins a tie → `cancelled`); retryable model errors retried once per run (backoff 500 ms × 2^n + jitter, interruptible); ≤ 3 tool calls per step (rest → `too_many_tool_calls` result), executed sequentially (same local Ollama embeds KB queries); unexpected errors rethrown. Per-tool timeouts live in the registry (P8.2). Config + `AGENT_DEADLINE_MS` 90000, `AGENT_MAX_STEPS` 4, `AGENT_TOKEN_BUDGET` 16000 (hypotheses). CLI `scripts/agent-ask.ts "<question>" [--json]` (per-step trace: tools/outcomes/tokens/latency; exit 2 when not answered; Ctrl+C → `cancelled`; control chars stripped from model output; movie tools via the repository without the Redis cache, PG connected lazily; LAB). Verified: 20 loop tests (scripted fake model, real registry), 9/9 mutations caught; CLI smoke in the sandbox with unreachable Ollama → `model_error` after 1 retry, clean exit 2. Found: `OLLAMA_URL` is a RAG section key, so setting it without `QDRANT_URL` fails the CLI at import (rag.ts fail-fast). **Owner:** live runs → turn-2 tokens/latency → size budget/deadline.
- [ ] P8.4 observability — GenAI semconv spans `invoke_agent` → `chat` / `execute_tool` (no prompt bodies); metrics `agent_runs_total{stop_reason}`, `agent_tool_calls_total{tool,outcome}`, steps, tokens.
- [ ] P8.5 eval — task set (expected tool/args/answer facts), task success, tool-selection accuracy, argument correctness, trajectory length; recorded fixtures offline in `npm test` + live `scripts/agent-eval.ts` (owner).
- [ ] P8.6 HTTP endpoint (approval) — Zod, `rateLimit`, deadline, AbortSignal.
- [ ] P8.7 MCP server, stdio (dependency approval).
- [ ] P8.8 exercises — malicious instruction in an eval-corpus document (not the live collection); tool timeout mid-loop; compare two models on the eval set.

**Next task:** owner runs `scripts/agent-ask.ts` live (questions in the session report) → size token budget / deadline → P8.4 observability.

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

