import { z } from "zod";
import type { ParsedToolCall, ToolDefinition } from "./ollama-chat-client.ts";
import { neutralizeToolResult } from "./tool-result-safety.ts";

// Tool registry of the agent (P8.2). One Zod schema per tool is both the JSON Schema the
// model sees and the validator of the arguments it sends back. Every way a call can go wrong
// (unknown tool, unparseable or invalid arguments, timeout, tool failure) becomes a
// structured result for the model, so the loop (P8.3) can let it correct itself; only the
// caller's cancellation is thrown.
//
// Results are untrusted data: serialized as JSON, then neutralizeToolResult.

/** Hard cap on a serialized result; tools bound their own output well below it. */
const DEFAULT_MAX_RESULT_CHARS = 8_000;

/** Bound on validation messages sent to the model. */
const MAX_ISSUES_CHARS = 500;

export const TOOL_OUTCOMES = ["ok", "unknown_tool", "invalid_args", "timeout", "error"] as const;
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number];

/**
 * A failure a tool reports on purpose; `message` is shown to the model, so it must not
 * carry internals (hosts, SQL, stack traces) or untrusted input.
 */
export class ToolError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, options: { retryable: boolean; cause?: unknown }) {
    super(message, { cause: options.cause });
    this.name = "ToolError";
    this.code = code;
    this.retryable = options.retryable;
  }
}

export interface ToolContext {
  /** Aborts on the caller's cancellation or the tool's timeout. */
  signal: AbortSignal;
}

export interface AgentToolSpec<S extends z.ZodType> {
  name: string;
  description: string;
  /** Arguments schema; must describe a JSON object. */
  schema: S;
  timeoutMs: number;
  /** Returns a JSON-serializable, bounded result. */
  execute(args: z.output<S>, context: ToolContext): Promise<unknown>;
}

/** A tool with its argument type erased (validation happens inside). */
export interface AgentTool {
  readonly name: string;
  readonly definition: ToolDefinition;
  readonly timeoutMs: number;
  prepare(
    rawArguments: unknown,
  ): { ok: true; run: (context: ToolContext) => Promise<unknown> } | { ok: false; message: string };
}

export function defineTool<S extends z.ZodType>(spec: AgentToolSpec<S>): AgentTool {
  // io "input": fields with a default are optional for the model. Zod adds "$schema",
  // which the model doesn't need.
  const { $schema: _ignored, ...parameters } = z.toJSONSchema(spec.schema, { io: "input" });
  if (parameters["type"] !== "object") {
    throw new Error(`Tool ${spec.name}: arguments schema must be an object`);
  }

  return Object.freeze({
    name: spec.name,
    timeoutMs: spec.timeoutMs,
    definition: { name: spec.name, description: spec.description, parameters },
    prepare(rawArguments: unknown) {
      const parsed = spec.schema.safeParse(rawArguments);
      if (!parsed.success) {
        return { ok: false as const, message: formatIssues(parsed.error) };
      }
      return {
        ok: true as const,
        run: (context: ToolContext) => spec.execute(parsed.data, context),
      };
    },
  });
}

/** Zod messages ("Invalid UUID", "expected one of …") carry no input values. */
function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "(arguments)"}: ${issue.message}`)
    .join("; ")
    .slice(0, MAX_ISSUES_CHARS);
}

export interface ToolExecution {
  /** The name the model asked for (may be unknown — don't use it as a metric label). */
  name: string;
  outcome: ToolOutcome;
  /** What goes back to the model as the `role: "tool"` message content. */
  content: string;
  durationMs: number;
  /** The original error of `error`/`timeout`, for logs (never sent to the model). */
  error?: unknown;
}

export interface ToolRegistryOptions {
  maxResultChars?: number;
}

export class ToolRegistry {
  private readonly tools: ReadonlyMap<string, AgentTool>;
  private readonly maxResultChars: number;

  constructor(tools: readonly AgentTool[], options: ToolRegistryOptions = {}) {
    const byName = new Map<string, AgentTool>();
    for (const tool of tools) {
      if (byName.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
      byName.set(tool.name, tool);
    }
    this.tools = byName;
    this.maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  }

  get names(): string[] {
    return [...this.tools.keys()];
  }

  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((tool) => tool.definition);
  }

  /**
   * Runs one tool call. Never throws for tool problems; rethrows the caller's cancellation
   * (`signal.reason`), so the loop can tell deadline from client disconnect.
   */
  async execute(call: ParsedToolCall, signal?: AbortSignal): Promise<ToolExecution> {
    signal?.throwIfAborted();
    const started = performance.now();
    const finish = (
      outcome: ToolOutcome,
      payload: Record<string, unknown>,
      error?: unknown,
    ): ToolExecution => ({
      name: call.name,
      outcome,
      content: neutralizeToolResult(JSON.stringify(payload)),
      durationMs: performance.now() - started,
      ...(error === undefined ? {} : { error }),
    });
    const failure = (code: string, message: string, retryable: boolean) => ({
      ok: false,
      error: { code, message, retryable },
    });

    const tool = this.tools.get(call.name);
    if (!tool) {
      // The requested name is model output: not echoed back.
      return finish(
        "unknown_tool",
        failure("unknown_tool", `Unknown tool. Available tools: ${this.names.join(", ")}`, false),
      );
    }

    if (!call.ok) {
      return finish("invalid_args", failure("invalid_args", call.error, false));
    }

    const prepared = tool.prepare(call.arguments);
    if (!prepared.ok) {
      return finish("invalid_args", failure("invalid_args", prepared.message, false));
    }

    const timeout = AbortSignal.timeout(tool.timeoutMs);
    const toolSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let result: unknown;
    try {
      result = await untilAborted(prepared.run({ signal: toolSignal }), toolSignal);
    } catch (error: unknown) {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted) {
        return finish(
          "timeout",
          failure("timeout", `Tool timed out after ${tool.timeoutMs}ms`, true),
          error,
        );
      }
      if (error instanceof ToolError) {
        return finish("error", failure(error.code, error.message, error.retryable), error);
      }
      return finish("error", failure("internal_error", "Tool failed", false), error);
    }

    let serialized: string;
    try {
      serialized = JSON.stringify({ ok: true, result });
    } catch (error: unknown) {
      return finish("error", failure("internal_error", "Tool failed", false), error);
    }
    if (serialized.length > this.maxResultChars) {
      // A tool that doesn't bound its output is a bug; truncated JSON would mislead the model.
      return finish(
        "error",
        failure("result_too_large", "Tool result too large", false),
        new Error(`Tool ${tool.name} result ${serialized.length} > ${this.maxResultChars} chars`),
      );
    }
    return {
      name: call.name,
      outcome: "ok",
      content: neutralizeToolResult(serialized),
      durationMs: performance.now() - started,
    };
  }
}

/**
 * Settles with the task, or rejects with the signal's reason once it aborts — even if the
 * task ignores its signal (e.g. a PG query that can't be cancelled). The task keeps running
 * in the background then; its late rejection is swallowed, not left unhandled.
 * LAB: simplified — production would cancel the query itself (pg `query_timeout` /
 * `pg_cancel_backend`), not only stop waiting for it.
 */
function untilAborted<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    task.catch(() => {});
    return Promise.reject(signal.reason as Error);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
    // Also the handler of a late rejection: rejecting a settled promise is a no-op.
    task.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error as Error);
      },
    );
  });
}
