import { z } from "zod";
import type { AgentThinkMode } from "../../config/agent.ts";
import { isTransientUpstreamError } from "../rag/rag.errors.ts";
import { AgentModelError } from "./agent.errors.ts";

// One chat turn against Ollama's native API (P8.1): POST {url}/api/chat with `tools`,
// `stream: false` — or `stream: true` when the caller passes onContentDelta (Ask streaming,
// 2026-12-13): NDJSON chunks are read as they arrive, text deltas go to the callback, and the
// result is the same ChatResult as without streaming. Plain fetch on purpose (no SDK), like ollama-embedding.provider.ts:
// timeout, cancellation and error mapping stay visible.
//
// The client does one call and never retries: a turn costs 5–12 s (P8.0 spike), so the
// retry decision belongs to the agent loop (P8.3), which knows the remaining deadline.
// It never logs: messages hold user input and tool results.

/** Upstream error text kept in our error message (never the request). */
const MAX_ERROR_DETAIL = 200;

// --- Public types -------------------------------------------------------------------------

/** A tool as the model sees it. `parameters` is a JSON Schema object (P8.2 registry). */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** A tool call the model made earlier, sent back in the assistant message of the history. */
export interface ToolCallRequest {
  name: string;
  arguments: Record<string, unknown>;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: readonly ToolCallRequest[] }
  | { role: "tool"; toolName: string; content: string };

/**
 * A tool call as returned by the model. Arguments are NOT validated here (that is the
 * registry's job, P8.2); only a string that is not JSON is reported, so the loop can
 * return `invalid_args` to the model instead of failing the run.
 */
export type ParsedToolCall =
  | { name: string; ok: true; arguments: unknown }
  | { name: string; ok: false; error: string };

export interface ChatResult {
  /** Final text (empty when the model only called tools). */
  content: string;
  toolCalls: ParsedToolCall[];
  doneReason: string | null;
  /** done_reason "length": output hit the limit — the content is cut, not an answer. */
  truncated: boolean;
  /**
   * prompt + output tokens reached num_ctx: Ollama may have dropped the start of the
   * prompt without an error. LAB: heuristic — Ollama's truncation is not observable
   * directly in the response; treat the turn as unreliable.
   */
  contextSaturated: boolean;
  /** Length of the model's thinking text; the text itself is dropped (never logged). */
  thinkingLength: number;
  usage: {
    /** null when Ollama omits it (e.g. the whole prompt came from its cache). */
    promptTokens: number | null;
    outputTokens: number | null;
  };
  durations: {
    wallMs: number;
    totalMs: number | null;
    /** Model load time; large on a cold start (P8.0: 5.6 s). */
    loadMs: number | null;
  };
}

export interface OllamaChatClientOptions {
  url: string;
  model: string;
  think: AgentThinkMode;
  /** Per-call timeout, combined with the caller's signal. */
  timeoutMs: number;
  /** Sent as options.num_ctx: never rely on Ollama's default window. */
  numCtx: number;
  /** options.temperature; omitted = the model's default (the agent omits it). */
  temperature?: number;
  /** options.num_predict (max output tokens); omitted = unbounded (the agent omits it). */
  numPredict?: number;
  /** Injection point for tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

export interface ChatRequest {
  messages: readonly ChatMessage[];
  tools?: readonly ToolDefinition[];
  signal?: AbortSignal;
  /**
   * Streams the turn: called with each piece of answer text as Ollama produces it (never with
   * thinking or tool calls). The returned ChatResult is still the whole turn.
   */
  onContentDelta?: (text: string) => void;
  /** Per-call thinking override; omitted = the client's `think` mode. */
  think?: boolean;
}

// --- Wire format --------------------------------------------------------------------------

const optionalCount = z.number().int().nonnegative().optional();

const ChatResponseSchema = z.object({
  message: z.object({
    content: z.string().default(""),
    thinking: z.string().optional(),
    tool_calls: z
      .array(z.object({ function: z.object({ name: z.string(), arguments: z.unknown() }) }))
      .optional(),
  }),
  done_reason: z.string().optional(),
  total_duration: optionalCount,
  load_duration: optionalCount,
  prompt_eval_count: optionalCount,
  eval_count: optionalCount,
});

type ChatResponse = z.infer<typeof ChatResponseSchema>;

/** One NDJSON line of a streamed turn; counts and done_reason come on the `done` line. */
const StreamChunkSchema = z.object({
  message: z
    .object({
      content: z.string().default(""),
      thinking: z.string().optional(),
      tool_calls: ChatResponseSchema.shape.message.shape.tool_calls,
    })
    .optional(),
  done: z.boolean().default(false),
  done_reason: z.string().optional(),
  total_duration: optionalCount,
  load_duration: optionalCount,
  prompt_eval_count: optionalCount,
  eval_count: optionalCount,
  /** Ollama reports a failure after the 200 status line as an `{"error": "..."}` line. */
  error: z.string().optional(),
});

/**
 * Reads a streamed turn and assembles it into the non-streamed response shape. Lines may be
 * split across network chunks: only complete lines (terminated by "\n") are parsed.
 */
async function readStreamedTurn(
  response: Response,
  onContentDelta: (text: string) => void,
): Promise<unknown> {
  if (response.body === null) {
    throw new AgentModelError("invalid_response", "Ollama chat stream has no body", {
      retryable: false,
    });
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let thinking = "";
  const toolCalls: unknown[] = [];
  let final: z.infer<typeof StreamChunkSchema> | undefined;

  const handleLine = (line: string): void => {
    const parsed = StreamChunkSchema.safeParse(JSON.parse(line));
    if (!parsed.success) {
      throw new AgentModelError("invalid_response", "Unexpected Ollama chat stream chunk", {
        retryable: false,
      });
    }
    const chunk = parsed.data;
    if (chunk.error !== undefined) {
      // E.g. the model runner died mid-answer: another attempt may succeed.
      throw new AgentModelError(
        "unavailable",
        `Ollama chat stream failed: ${chunk.error.slice(0, MAX_ERROR_DETAIL)}`,
        { retryable: true },
      );
    }
    if (chunk.message) {
      if (chunk.message.content !== "") {
        content += chunk.message.content;
        onContentDelta(chunk.message.content);
      }
      thinking += chunk.message.thinking ?? "";
      toolCalls.push(...(chunk.message.tool_calls ?? []));
    }
    if (chunk.done) final = chunk;
  };

  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== "") handleLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim() !== "") handleLine(buffer.trim());

  if (final === undefined) {
    throw new AgentModelError("unavailable", "Ollama chat stream ended before it was done", {
      retryable: true,
    });
  }

  return {
    message: {
      content,
      ...(thinking === "" ? {} : { thinking }),
      ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
    },
    done_reason: final.done_reason,
    total_duration: final.total_duration,
    load_duration: final.load_duration,
    prompt_eval_count: final.prompt_eval_count,
    eval_count: final.eval_count,
  };
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case "tool":
      return { role: "tool", tool_name: message.toolName, content: message.content };
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                function: { name: call.name, arguments: call.arguments },
              })),
            }
          : {}),
      };
    default:
      return { role: message.role, content: message.content };
  }
}

/** Ollama returns arguments as an object; a string is parsed defensively (P8.0 assumption). */
export function parseToolCall(name: string, raw: unknown): ParsedToolCall {
  if (typeof raw !== "string") return { name, ok: true, arguments: raw };
  try {
    return { name, ok: true, arguments: JSON.parse(raw) as unknown };
  } catch {
    // The raw text is model output and may echo user input: keep only its length.
    return { name, ok: false, error: `arguments are not valid JSON (${raw.length} chars)` };
  }
}

const nsToMs = (ns: number | undefined): number | null =>
  ns === undefined ? null : ns / 1e6;

// --- Client -------------------------------------------------------------------------------

export class OllamaChatClient {
  readonly model: string;

  private readonly endpoint: string;
  private readonly think: AgentThinkMode;
  private readonly timeoutMs: number;
  private readonly numCtx: number;
  private readonly temperature: number | undefined;
  private readonly numPredict: number | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaChatClientOptions) {
    this.endpoint = `${options.url.replace(/\/+$/, "")}/api/chat`;
    this.model = options.model;
    this.think = options.think;
    this.timeoutMs = options.timeoutMs;
    this.numCtx = options.numCtx;
    this.temperature = options.temperature;
    this.numPredict = options.numPredict;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    const { signal } = request;
    signal?.throwIfAborted();

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const started = performance.now();

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(this.buildBody(request)),
        signal: requestSignal,
      });

      if (!response.ok) {
        throw new AgentModelError(
          "http",
          `Ollama chat failed: HTTP ${response.status}${await errorDetail(response)}`,
          // 404 = model not pulled, 400 = e.g. model without tools/thinking support.
          {
            retryable: isTransientUpstreamError({ status: response.status }),
            status: response.status,
          },
        );
      }

      // Reading the body is still bounded by requestSignal.
      let body: unknown;
      try {
        body = request.onContentDelta
          ? await readStreamedTurn(response, request.onContentDelta)
          : await response.json();
      } catch (error: unknown) {
        if (requestSignal.aborted) throw error;
        if (error instanceof AgentModelError) throw error;
        throw new AgentModelError("invalid_response", "Ollama chat returned invalid JSON", {
          retryable: false,
          cause: error,
        });
      }

      const parsed = ChatResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new AgentModelError(
          "invalid_response",
          `Unexpected Ollama chat response: ${parsed.error.issues
            .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
            .join("; ")
            .slice(0, MAX_ERROR_DETAIL)}`,
          { retryable: false },
        );
      }

      return this.toResult(parsed.data, performance.now() - started);
    } catch (error: unknown) {
      // Caller cancelled: rethrow as is, the caller decides by `signal.reason`.
      if (signal?.aborted) throw error;
      if (error instanceof AgentModelError) throw error;

      if (timeout.aborted) {
        throw new AgentModelError(
          "timeout",
          `Ollama chat timed out after ${this.timeoutMs}ms`,
          { retryable: true, cause: error },
        );
      }

      // undici's fetch rejects with TypeError("fetch failed") when Ollama is not running.
      const retryable = isTransientUpstreamError(error);
      throw new AgentModelError(
        retryable ? "unavailable" : "invalid_response",
        `Ollama chat failed: ${error instanceof Error ? error.message : String(error)}`,
        { retryable, cause: error },
      );
    }
  }

  private buildBody(request: ChatRequest): Record<string, unknown> {
    return {
      model: this.model,
      stream: request.onContentDelta !== undefined,
      messages: request.messages.map(toWireMessage),
      ...(request.tools?.length
        ? {
            tools: request.tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
          }
        : {}),
      ...(request.think !== undefined
        ? { think: request.think }
        : this.think === "omit"
          ? {}
          : { think: this.think === "on" }),
      options: {
        num_ctx: this.numCtx,
        ...(this.temperature === undefined ? {} : { temperature: this.temperature }),
        ...(this.numPredict === undefined ? {} : { num_predict: this.numPredict }),
      },
    };
  }

  private toResult(response: ChatResponse, wallMs: number): ChatResult {
    const { message } = response;
    const promptTokens = response.prompt_eval_count ?? null;
    const outputTokens = response.eval_count ?? null;
    const doneReason = response.done_reason ?? null;

    return {
      content: message.content,
      toolCalls: (message.tool_calls ?? []).map((call) =>
        parseToolCall(call.function.name, call.function.arguments),
      ),
      doneReason,
      truncated: doneReason === "length",
      contextSaturated:
        promptTokens !== null && promptTokens + (outputTokens ?? 0) >= this.numCtx,
      thinkingLength: message.thinking?.length ?? 0,
      usage: { promptTokens, outputTokens },
      durations: {
        wallMs,
        totalMs: nsToMs(response.total_duration),
        loadMs: nsToMs(response.load_duration),
      },
    };
  }
}

/** `: <error>` from Ollama's `{ "error": "..." }` body, bounded; "" when absent. */
async function errorDetail(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    const message = (body as { error?: unknown } | null)?.error;
    return typeof message === "string" && message
      ? `: ${message.slice(0, MAX_ERROR_DETAIL)}`
      : "";
  } catch {
    return "";
  }
}
