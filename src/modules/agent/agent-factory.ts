import type { AgentConfig, AgentThinkMode } from "../../config/agent.ts";
import { DEFAULT_LOOP_LIMITS, type AgentDependencies } from "./agent-loop.ts";
import { createAgentTools, type AgentToolDependencies } from "./agent-tools.ts";
import { OllamaChatClient } from "./ollama-chat-client.ts";
import { ToolRegistry } from "./tool-registry.ts";

// One place that turns AgentConfig + services into the loop's dependencies: used by the API
// (agent.controller.ts, P8.6) and the CLIs (scripts/agent-runtime.ts). Services are passed
// in, so this module has no side effects on import.

export function createAgentDependencies(
  config: AgentConfig,
  services: AgentToolDependencies,
  options: { think?: AgentThinkMode } = {},
): Required<Pick<AgentDependencies, "model" | "registry" | "limits">> {
  return {
    model: new OllamaChatClient({
      url: config.ollamaUrl,
      model: config.chatModel,
      think: options.think ?? config.think,
      timeoutMs: config.turnTimeoutMs,
      numCtx: config.numCtx,
    }),
    registry: new ToolRegistry(createAgentTools(services)),
    limits: {
      ...DEFAULT_LOOP_LIMITS,
      maxSteps: config.maxSteps,
      deadlineMs: config.deadlineMs,
      tokenBudget: config.tokenBudget,
    },
  };
}
