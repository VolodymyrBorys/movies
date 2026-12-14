import { Router } from "express";
import { askAgent, askAgentStream } from "../modules/agent/agent.controller.ts";
import { protect } from "../modules/auth/auth.middleware.ts";
import { agentAskBodySchema } from "../modules/agent/validation/agent-ask.ts";
import { asyncHandler } from "../utils/errors.ts";
import { rateLimit } from "../utils/rate-limit.ts";
import { validate } from "../utils/validate-query.ts";

export const router = Router();

router.post(
  "/agent/ask",
  // P12.4: signed-in users only (viewer+); CSRF Origin check first.
  ...protect("viewer"),
  validate("body", agentAskBodySchema),
  // Not billed (local Ollama) but GPU-bound: per-client/global rate limit (P7.5 mechanism),
  // then the in-process concurrency gate in the handler (P8.6).
  asyncHandler(rateLimit("agent_ask")),
  asyncHandler(askAgent),
);

// Same chain as /agent/ask (one rate-limit route and one concurrency gate for both: they are
// the same GPU work); the answer is streamed as SSE (src/modules/agent/agent-sse.ts).
router.post(
  "/agent/ask/stream",
  ...protect("viewer"),
  validate("body", agentAskBodySchema),
  asyncHandler(rateLimit("agent_ask")),
  asyncHandler(askAgentStream),
);
