// Fixed label values of the agent (P8.4), shared by the loop, the registry, spans and
// src/infrastructure/metrics.ts. Dependency-free on purpose: metrics.ts imports it, so it
// must not pull in the agent's modules.

export const AGENT_NAME = "movies-agent";

/** Why a run ended; see agent-loop.ts for each value. */
export const AGENT_STOP_REASONS = [
  "answered",
  "max_steps",
  "budget",
  "deadline",
  "cancelled",
  "model_error",
  "context_exhausted",
] as const;
export type AgentStopReason = (typeof AGENT_STOP_REASONS)[number];

/** Registered tools (agent-tools.ts). Any other name the model sends is labelled "unknown". */
export const AGENT_TOOL_NAMES = ["searchKnowledgeBase", "listMovies", "getMovie"] as const;
export type AgentToolLabel = (typeof AGENT_TOOL_NAMES)[number] | "unknown";

/** Model output → bounded metric/span label (never the raw name). */
export function agentToolLabel(name: string): AgentToolLabel {
  return (AGENT_TOOL_NAMES as readonly string[]).includes(name)
    ? (name as AgentToolLabel)
    : "unknown";
}

/** ToolRegistry.execute outcomes. */
export const TOOL_OUTCOMES = ["ok", "unknown_tool", "invalid_args", "timeout", "error"] as const;
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number];

/** Per tool call in the loop: registry outcomes + "skipped" (over the per-step cap). */
export const AGENT_TOOL_CALL_OUTCOMES = [...TOOL_OUTCOMES, "skipped"] as const;
export type AgentToolCallOutcome = (typeof AGENT_TOOL_CALL_OUTCOMES)[number];

export const AGENT_MODEL_ERROR_KINDS = ["http", "timeout", "unavailable", "invalid_response"] as const;
export type AgentModelErrorKind = (typeof AGENT_MODEL_ERROR_KINDS)[number];

/** Per model call (attempt): ok, an error kind, or cancelled by the run (deadline/caller). */
export const AGENT_MODEL_CALL_OUTCOMES = ["ok", ...AGENT_MODEL_ERROR_KINDS, "cancelled"] as const;
export type AgentModelCallOutcome = (typeof AGENT_MODEL_CALL_OUTCOMES)[number];
