import { AppError, ErrorCode } from "../../utils/errors.ts";
import {
  ClientDisconnectedError,
  RequestDeadlineExceededError,
  ServerShuttingDownError,
} from "../../utils/request-signal.ts";
import { agentToolLabel, type AgentStopReason, type AgentToolCallOutcome, type AgentToolLabel } from "./agent-labels.ts";
import type { AgentRunResult } from "./agent-loop.ts";

// HTTP contract of POST /v1/agent/ask (P8.6, owner-approved 2026-12-04).
//
// | Run outcome                                   | Status | Body / code               |
// | --------------------------------------------- | ------ | ------------------------- |
// | answered                                      | 200    | data.answer               |
// | max_steps / budget / context_exhausted        | 200    | data.answer = null, data.stopReason (a defined outcome; retrying rarely helps) |
// | deadline (the loop's own, or the request's)   | 504    | DEADLINE_EXCEEDED         |
// | cancelled: client disconnected                | 499    | CLIENT_CLOSED_REQUEST (log only) |
// | cancelled: server shutting down               | 503    | SERVICE_SHUTTING_DOWN     |
// | model_error, retryable                        | 503    | DEPENDENCY_UNAVAILABLE    |
// | model_error, not retryable                    | 502    | DEPENDENCY_FAILED         |
// | over AGENT_MAX_CONCURRENT                     | 503    | AGENT_BUSY + Retry-After  |
//
// Client-facing messages are fixed strings. The response carries no thinking, tool
// arguments or tool results: only tool names (fixed enum) and outcomes.

export interface AgentAskResponse {
  data: {
    /** Untrusted model output; null when the run stopped on a limit. */
    answer: string | null;
    stopReason: AgentStopReason;
    model: string;
    steps: number;
    toolCalls: Array<{ tool: AgentToolLabel; outcome: AgentToolCallOutcome }>;
    usage: { inputTokens: number; outputTokens: number };
    durationMs: number;
  };
}

/** Stop reasons answered with 200. */
const COMPLETED: ReadonlySet<AgentStopReason> = new Set([
  "answered",
  "max_steps",
  "budget",
  "context_exhausted",
]);

export function toAgentAskResponse(result: AgentRunResult, model: string): AgentAskResponse {
  return {
    data: {
      answer: result.stopReason === "answered" ? result.answer : null,
      stopReason: result.stopReason,
      model,
      steps: result.steps.length,
      toolCalls: result.steps.flatMap((step) =>
        step.toolCalls.map((call) => ({ tool: agentToolLabel(call.name), outcome: call.outcome })),
      ),
      usage: { inputTokens: result.usage.promptTokens, outputTokens: result.usage.outputTokens },
      durationMs: Math.round(result.durationMs),
    },
  };
}

function fail(statusCode: number, code: string, message: string, retryable: boolean, cause?: unknown) {
  return new AppError(message, {
    statusCode,
    code,
    retryable,
    expose: true,
    ...(cause === undefined ? {} : { cause }),
  });
}

/** null = answer with 200; otherwise the error for errorHandler. */
export function agentRunToHttpError(result: AgentRunResult, signal: AbortSignal): AppError | null {
  if (COMPLETED.has(result.stopReason)) return null;

  if (result.stopReason === "deadline") {
    return fail(504, ErrorCode.DEADLINE_EXCEEDED, "Request deadline exceeded", true);
  }

  if (result.stopReason === "cancelled") {
    const reason: unknown = signal.reason;
    if (reason instanceof ClientDisconnectedError) {
      return fail(499, "CLIENT_CLOSED_REQUEST", "Client closed request", false);
    }
    if (reason instanceof ServerShuttingDownError) {
      return fail(503, "SERVICE_SHUTTING_DOWN", "Server is shutting down", true);
    }
    if (reason instanceof RequestDeadlineExceededError) {
      // Safety net only: the request deadline is set above the loop's own.
      return fail(504, ErrorCode.DEADLINE_EXCEEDED, "Request deadline exceeded", true);
    }
  }

  if (result.stopReason === "model_error") {
    return result.error?.retryable
      ? fail(503, ErrorCode.DEPENDENCY_UNAVAILABLE, "Upstream dependency unavailable", true, result.error)
      : fail(502, "DEPENDENCY_FAILED", "Upstream dependency failed", false, result.error);
  }

  return fail(500, "INTERNAL_ERROR", "Internal server error", false, result);
}

export function agentBusyError(): AppError {
  return fail(503, "AGENT_BUSY", "Agent is busy, retry later", true);
}
