import { z } from "zod";

// POST /v1/agent/ask[/stream] (P8.6). Limits and model are server config (AGENT_*), not
// client knobs — each would let one client buy more GPU time. Exception (owner, 2026-12-13):
// `think` — thinking is off by default for a fast first word; a user who wants a more careful
// answer asks for it. Its extra GPU time stays bounded by the run deadline, the token budget,
// the per-user rate limit and the concurrency gate.
export const MAX_AGENT_QUESTION_LENGTH = 2_000;

export const agentAskBodySchema = z
  .object({
    question: z.string().trim().min(1).max(MAX_AGENT_QUESTION_LENGTH),
    think: z.boolean().optional(),
  })
  .strict();

export type AgentAskBody = z.infer<typeof agentAskBodySchema>;
