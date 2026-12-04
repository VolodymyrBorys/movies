import { z } from "zod";

// POST /v1/agent/ask (P8.6). Only the question: limits, model and thinking are server
// config (AGENT_*), not client knobs — each would let one client buy more GPU time.
export const MAX_AGENT_QUESTION_LENGTH = 2_000;

export const agentAskBodySchema = z
  .object({
    question: z.string().trim().min(1).max(MAX_AGENT_QUESTION_LENGTH),
  })
  .strict();

export type AgentAskBody = z.infer<typeof agentAskBodySchema>;
