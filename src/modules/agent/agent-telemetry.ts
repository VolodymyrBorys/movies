import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import {
  agentModelCallDuration,
  agentRunDuration,
  agentRunSteps,
  agentRunsTotal,
  agentTokensTotal,
  agentToolCallsTotal,
} from "../../infrastructure/metrics.ts";
import { tracer } from "../../infrastructure/spans.ts";
import { AgentModelError } from "./agent.errors.ts";
import {
  AGENT_NAME,
  type AgentModelCallOutcome,
  type AgentStopReason,
  type AgentToolLabel,
  type ToolOutcome,
} from "./agent-labels.ts";
import type { ChatResult } from "./ollama-chat-client.ts";
import type { ToolExecution } from "./tool-registry.ts";

// Agent spans and metrics (P8.4), following the OpenTelemetry GenAI semantic conventions:
//
//   invoke_agent movies-agent            INTERNAL, one per run
//   ├─ chat <model>                      CLIENT, one per model call attempt (a retry = 2 spans)
//   └─ execute_tool <tool>               INTERNAL, one per executed tool call
//        └─ rag knowledge-base search …  (existing RAG spans nest here)
//
// Data rules as in src/infrastructure/spans.ts: counts, names from fixed enums, outcomes —
// never the question, prompts, thinking, tool arguments, tool results or the answer (the
// GenAI content attributes are opt-in and stay off). Custom attributes use `agent.*`.
//
// Status: ERROR when our side failed (model error, tool error/timeout, a run stopped by
// deadline or a failure). A model mistake (invalid_args, unknown_tool) and a caller's
// cancellation stay UNSET: they are outcomes, not faults. A run stopped by a limit
// (budget, max_steps, context_exhausted) is ERROR with error.type = the stop reason, so
// "runs that didn't answer" is one query in Tempo.

const PROVIDER = "ollama";

export type AbortKind = "deadline" | "cancelled";

/** Runs the whole agent in the `invoke_agent` span; records run metrics from the result. */
export function withInvokeAgentSpan<T extends RunSummary>(
  model: string,
  run: () => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(
    `invoke_agent ${AGENT_NAME}`,
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.provider.name": PROVIDER,
        "gen_ai.request.model": model,
      },
    },
    async (span) => {
      try {
        const result = await run();
        span.setAttributes({
          "agent.stop_reason": result.stopReason,
          "agent.steps": result.steps.length,
          "gen_ai.usage.input_tokens": result.usage.promptTokens,
          "gen_ai.usage.output_tokens": result.usage.outputTokens,
        });
        if (result.stopReason !== "answered" && result.stopReason !== "cancelled") {
          span.setAttribute("error.type", result.stopReason);
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        recordRun(result);
        return result;
      } catch (error: unknown) {
        // A bug (the loop rethrows only unexpected errors): no run metric, the span shows it.
        span.recordException(error instanceof Error ? error : String(error));
        span.setAttribute("error.type", error instanceof Error ? error.name : "unknown");
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

/** What the run span and metrics need from AgentRunResult (kept structural: no cycle). */
export interface RunSummary {
  stopReason: AgentStopReason;
  steps: readonly unknown[];
  usage: { promptTokens: number; outputTokens: number };
  durationMs: number;
}

function recordRun(result: RunSummary): void {
  const labels = { stop_reason: result.stopReason };
  agentRunsTotal.inc(labels);
  agentRunDuration.observe(labels, result.durationMs / 1000);
  agentRunSteps.observe(result.steps.length);
  agentTokensTotal.inc({ type: "input" }, result.usage.promptTokens);
  agentTokensTotal.inc({ type: "output" }, result.usage.outputTokens);
}

/**
 * One model call attempt in a `chat <model>` span + agent_model_call_duration_seconds.
 * `abortKind` is asked only after the run's signal fired.
 */
export function withChatSpan(
  model: string,
  step: number,
  signal: AbortSignal,
  abortKind: () => AbortKind,
  call: () => Promise<ChatResult>,
): Promise<ChatResult> {
  return tracer.startActiveSpan(
    `chat ${model}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": PROVIDER,
        "gen_ai.request.model": model,
        "agent.step": step,
      },
    },
    async (span) => {
      const started = performance.now();
      const observe = (outcome: AgentModelCallOutcome) =>
        agentModelCallDuration.observe({ outcome }, (performance.now() - started) / 1000);
      try {
        const turn = await call();
        observe("ok");
        span.setAttributes({
          "gen_ai.response.finish_reasons": turn.doneReason === null ? [] : [turn.doneReason],
          "agent.tool_calls": turn.toolCalls.length,
          "agent.thinking_length": turn.thinkingLength,
          ...(turn.usage.promptTokens === null
            ? {}
            : { "gen_ai.usage.input_tokens": turn.usage.promptTokens }),
          ...(turn.usage.outputTokens === null
            ? {}
            : { "gen_ai.usage.output_tokens": turn.usage.outputTokens }),
        });
        return turn;
      } catch (error: unknown) {
        if (signal.aborted) {
          observe("cancelled");
          span.setAttribute("agent.abort_reason", abortKind());
        } else if (error instanceof AgentModelError) {
          observe(error.kind);
          span.setAttribute("error.type", error.kind);
          span.recordException(error);
          span.setStatus({ code: SpanStatusCode.ERROR });
        } else {
          span.setAttribute("error.type", error instanceof Error ? error.name : "unknown");
          span.recordException(error instanceof Error ? error : String(error));
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

const SYSTEM_FAILURES: ReadonlySet<ToolOutcome> = new Set(["error", "timeout"]);

/** One executed tool call in an `execute_tool <tool>` span + agent_tool_calls_total. */
export function withToolSpan(
  tool: AgentToolLabel,
  signal: AbortSignal,
  abortKind: () => AbortKind,
  execute: () => Promise<ToolExecution>,
): Promise<ToolExecution> {
  return tracer.startActiveSpan(
    `execute_tool ${tool}`,
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": tool,
        "gen_ai.tool.type": "function",
      },
    },
    async (span) => {
      try {
        const execution = await execute();
        agentToolCallsTotal.inc({ tool, outcome: execution.outcome });
        span.setAttribute("agent.tool.outcome", execution.outcome);
        // Only when the registry retried (P8.8): a recovered call is ok but slower.
        if (execution.attempts > 1) span.setAttribute("agent.tool.attempts", execution.attempts);
        if (SYSTEM_FAILURES.has(execution.outcome)) {
          span.setAttribute("error.type", execution.outcome);
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        return execution;
      } catch (error: unknown) {
        // The registry throws only on the run's cancellation.
        if (signal.aborted) {
          span.setAttribute("agent.abort_reason", abortKind());
        } else {
          span.recordException(error instanceof Error ? error : String(error));
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

/** A call over the per-step cap: counted, not executed, no span. */
export function recordSkippedToolCall(tool: AgentToolLabel): void {
  agentToolCallsTotal.inc({ tool, outcome: "skipped" });
}
