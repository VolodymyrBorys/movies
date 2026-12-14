import { z } from "zod";
import { httpUrl } from "./rag.ts";

// Agent config (P8), separate from env.ts and rag.ts: the agent talks to a local Ollama
// chat model and needs neither PG_* nor Qdrant/Gemini settings to load.
// Like env.ts, this module does NOT load `.env`: use `node --env-file-if-exists=.env`.
//
//   OLLAMA_URL               shared with RAG embeddings, default http://127.0.0.1:11434
//   OLLAMA_CHAT_MODEL        default qwen3:8b (P8.0 spike: 35/35 first-turn tool calls)
//   AGENT_THINK              on | off | omit (default off since 2026-12-13, owner: thinking
//                            delayed the first answer word by ~15 s). A request can ask for
//                            thinking with `think: true` in the body (POST /v1/agent/ask[/stream]).
//                            omit = don't send `think` (model default; for models without a
//                            thinking mode)
//   AGENT_TURN_TIMEOUT_MS    one model call, default 45000 (P8.3 live: warm turn 2 ≈ 22 s at
//                            ~21 tok/s, cold start +14 s; 30 s timed out on a cold first turn)
//   AGENT_NUM_CTX            context window sent as options.num_ctx, default 8192
//   AGENT_DEADLINE_MS        whole run (all model calls + tools), default 150000 (3 steps + 1 retry)
//   AGENT_MAX_STEPS          model calls per run, default 4 (the last one is offered no tools)
//   AGENT_TOKEN_BUDGET       prompt + output tokens per run as Ollama reports them, default 16000
//   AGENT_MAX_CONCURRENT     agent runs in flight per API process, default 1 (P8.6): one run keeps
//                            the local Ollama busy ~25 s, a second one doubles both latencies
//
// LAB: timeout, num_ctx, deadline, steps and token budget are hypotheses from the P8.0
// first-turn numbers only (prompt ≤ 506, output ≤ 328 tokens); later turns with tool results
// in the prompt are measured with scripts/agent-ask.ts (P8.3).

export const AGENT_THINK_MODES = ["on", "off", "omit"] as const;
export type AgentThinkMode = (typeof AGENT_THINK_MODES)[number];

const AgentEnvSchema = z.object({
  OLLAMA_URL: httpUrl.default("http://127.0.0.1:11434"),
  OLLAMA_CHAT_MODEL: z.string().trim().min(1).default("qwen3:8b"),
  AGENT_THINK: z.enum(AGENT_THINK_MODES).default("off"),
  AGENT_TURN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(45_000),
  AGENT_NUM_CTX: z.coerce.number().int().min(2_048).max(131_072).default(8_192),
  AGENT_DEADLINE_MS: z.coerce.number().int().min(1_000).max(600_000).default(150_000),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(10).default(4),
  AGENT_TOKEN_BUDGET: z.coerce.number().int().min(1_000).max(200_000).default(16_000),
  AGENT_MAX_CONCURRENT: z.coerce.number().int().min(1).max(16).default(1),
});

export interface AgentConfig {
  readonly ollamaUrl: string;
  readonly chatModel: string;
  readonly think: AgentThinkMode;
  readonly turnTimeoutMs: number;
  readonly numCtx: number;
  readonly deadlineMs: number;
  readonly maxSteps: number;
  readonly tokenBudget: number;
  readonly maxConcurrent: number;
}

export function loadAgentConfig(source: NodeJS.ProcessEnv): AgentConfig {
  const result = AgentEnvSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid agent configuration: ${details}`);
  }

  const env = result.data;

  return Object.freeze({
    ollamaUrl: env.OLLAMA_URL,
    chatModel: env.OLLAMA_CHAT_MODEL,
    think: env.AGENT_THINK,
    turnTimeoutMs: env.AGENT_TURN_TIMEOUT_MS,
    numCtx: env.AGENT_NUM_CTX,
    deadlineMs: env.AGENT_DEADLINE_MS,
    maxSteps: env.AGENT_MAX_STEPS,
    tokenBudget: env.AGENT_TOKEN_BUDGET,
    maxConcurrent: env.AGENT_MAX_CONCURRENT,
  });
}
