import { z } from "zod";
import type { ToolOutcome } from "./agent-labels.ts";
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

/**
 * Sent with every failed execution (P8.8): in the live eval the model read a tool timeout as
 * "the documentation does not specify" in 6/6 runs — a transient failure became a confident
 * false negative. The note says what the failure means and what to tell the user.
 */
export const TOOL_FAILURE_NOTE =
  "The tool call did not complete. This says nothing about whether the requested information " +
  "exists: tell the user the lookup failed, do not say the information is missing.";

// One automatic retry of a retryable failure of an idempotent tool (P8.8: the model never
// retried a timed-out search itself, 0/6). Backoff base × (1 + jitter ≤ 50%).
// LAB: hypotheses — a timed-out KB call then costs up to ~10.4 s of the 150 s run deadline.
const DEFAULT_TOOL_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 250;

export { TOOL_OUTCOMES, type ToolOutcome } from "./agent-labels.ts";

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
  /**
   * Safe to run again after a failure (read-only, or idempotent by key). Only these tools
   * are retried automatically; a mutating tool must not be retried without an idempotency key.
   */
  idempotent: boolean;
  /** Returns a JSON-serializable, bounded result. */
  execute(args: z.output<S>, context: ToolContext): Promise<unknown>;
}

/** A tool with its argument type erased (validation happens inside). */
export interface AgentTool {
  readonly name: string;
  readonly definition: ToolDefinition;
  readonly timeoutMs: number;
  readonly idempotent: boolean;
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
    idempotent: spec.idempotent,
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
  /** Total over all attempts, incl. the retry backoff. */
  durationMs: number;
  /** Runs of the tool: 0 when it never ran (unknown tool, invalid args), 2 after a retry. */
  attempts: number;
  /** The original error of `error`/`timeout`, for logs (never sent to the model). */
  error?: unknown;
}

export interface ToolRegistryOptions {
  maxResultChars?: number;
  /** Automatic retries of a retryable failure of an idempotent tool (default 1). */
  toolRetries?: number;
  retryDelayMs?: number;
  /** [0, 1); injectable for tests. */
  random?: () => number;
}

type AttemptResult =
  | { kind: "ok"; result: unknown }
  | { kind: "failed"; outcome: "error" | "timeout"; code: string; message: string; retryable: boolean; error: unknown };

export class ToolRegistry {
  private readonly tools: ReadonlyMap<string, AgentTool>;
  private readonly maxResultChars: number;
  private readonly toolRetries: number;
  private readonly retryDelayMs: number;
  private readonly random: () => number;

  constructor(tools: readonly AgentTool[], options: ToolRegistryOptions = {}) {
    const byName = new Map<string, AgentTool>();
    for (const tool of tools) {
      if (byName.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
      byName.set(tool.name, tool);
    }
    this.tools = byName;
    this.maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
    this.toolRetries = options.toolRetries ?? DEFAULT_TOOL_RETRIES;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.random = options.random ?? Math.random;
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
    // The model's own mistakes (unknown tool, invalid arguments): the tool never ran, no
    // failure note — the model must fix the call, not report a failed lookup.
    const rejected = (outcome: ToolOutcome, code: string, message: string): ToolExecution => ({
      name: call.name,
      outcome,
      content: neutralizeToolResult(JSON.stringify({ ok: false, error: { code, message, retryable: false } })),
      durationMs: performance.now() - started,
      attempts: 0,
    });

    const tool = this.tools.get(call.name);
    if (!tool) {
      // The requested name is model output: not echoed back.
      return rejected("unknown_tool", "unknown_tool", `Unknown tool. Available tools: ${this.names.join(", ")}`);
    }

    if (!call.ok) {
      return rejected("invalid_args", "invalid_args", call.error);
    }

    const prepared = tool.prepare(call.arguments);
    if (!prepared.ok) {
      return rejected("invalid_args", "invalid_args", prepared.message);
    }

    let attempts = 0;
    let attempt: AttemptResult;
    for (;;) {
      attempts++;
      attempt = await this.runOnce(tool, prepared.run, signal);
      if (attempt.kind === "ok" || !attempt.retryable || !tool.idempotent || attempts > this.toolRetries) break;
      await sleep(this.retryDelayMs * (1 + this.random() * 0.5), signal);
    }

    const finish = (outcome: ToolOutcome, payload: Record<string, unknown>, error?: unknown): ToolExecution => ({
      name: call.name,
      outcome,
      content: neutralizeToolResult(JSON.stringify(payload)),
      durationMs: performance.now() - started,
      attempts,
      ...(error === undefined ? {} : { error }),
    });

    if (attempt.kind === "failed") {
      return finish(
        attempt.outcome,
        toolFailure(attempt.code, attempt.message, attempt.retryable),
        attempt.error,
      );
    }

    let serialized: string;
    try {
      serialized = JSON.stringify({ ok: true, result: attempt.result });
    } catch (error: unknown) {
      return finish("error", toolFailure("internal_error", "Tool failed", false), error);
    }
    if (serialized.length > this.maxResultChars) {
      // A tool that doesn't bound its output is a bug; truncated JSON would mislead the model.
      return finish(
        "error",
        toolFailure("result_too_large", "Tool result too large", false),
        new Error(`Tool ${tool.name} result ${serialized.length} > ${this.maxResultChars} chars`),
      );
    }
    return {
      name: call.name,
      outcome: "ok",
      content: neutralizeToolResult(serialized),
      durationMs: performance.now() - started,
      attempts,
    };
  }

  /** One run with its own timeout; rethrows only the caller's cancellation. */
  private async runOnce(
    tool: AgentTool,
    run: (context: ToolContext) => Promise<unknown>,
    signal: AbortSignal | undefined,
  ): Promise<AttemptResult> {
    const timeout = AbortSignal.timeout(tool.timeoutMs);
    const toolSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return { kind: "ok", result: await untilAborted(run({ signal: toolSignal }), toolSignal) };
    } catch (error: unknown) {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted) {
        return { kind: "failed", outcome: "timeout", code: "timeout", message: `Tool timed out after ${tool.timeoutMs}ms`, retryable: true, error };
      }
      if (error instanceof ToolError) {
        return { kind: "failed", outcome: "error", code: error.code, message: error.message, retryable: error.retryable, error };
      }
      return { kind: "failed", outcome: "error", code: "internal_error", message: "Tool failed", retryable: false, error };
    }
  }
}

/** A failure payload for the model; execution failures (not model mistakes) carry the note. */
function toolFailure(code: string, message: string, retryable: boolean) {
  return { ok: false, error: { code, message, retryable }, note: TOOL_FAILURE_NOTE };
}

/** Backoff that the caller's cancellation interrupts (rethrows `signal.reason`). */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
