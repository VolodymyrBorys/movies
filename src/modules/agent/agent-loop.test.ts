import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentModelError } from "./agent.errors.ts";
import { runAgent, SYSTEM_PROMPT, type AgentDependencies, type AgentLimits, type AgentRunEvent } from "./agent-loop.ts";
import type { ChatRequest, ChatResult, ParsedToolCall } from "./ollama-chat-client.ts";
import { defineTool, TOOL_FAILURE_NOTE, ToolRegistry } from "./tool-registry.ts";

// The model is a scripted fake (plain async functions, no vi.fn); the registry and its
// tools are real, so tool outcomes flow through the loop as in production.

type Step = (request: ChatRequest) => Promise<ChatResult>;

function turn(overrides: Partial<ChatResult> = {}): ChatResult {
  return {
    content: "",
    toolCalls: [],
    doneReason: "stop",
    truncated: false,
    contextSaturated: false,
    thinkingLength: 100,
    usage: { promptTokens: 500, outputTokens: 200 },
    durations: { wallMs: 1, totalMs: 1, loadMs: 0 },
    ...overrides,
  };
}

const call = (name: string, args: unknown): ParsedToolCall => ({ name, ok: true, arguments: args });
const answer = (content: string, extra: Partial<ChatResult> = {}): Step => async () =>
  turn({ content, ...extra });
const tools = (...calls: ParsedToolCall[]): Step => async () => turn({ toolCalls: calls });

function scriptedModel(script: Step[]) {
  const requests: ChatRequest[] = [];
  return {
    requests,
    model: {
      model: "qwen3:8b",
      async chat(request: ChatRequest): Promise<ChatResult> {
        // Snapshot: the loop keeps appending to the same messages array.
        requests.push({ ...request, messages: [...request.messages] });
        const step = script[requests.length - 1];
        if (!step) throw new Error(`unexpected model call #${requests.length}`);
        return step(request);
      },
    },
  };
}

const lookup = defineTool({
  name: "lookup",
  description: "Look up a word",
  schema: z.object({ word: z.string().min(1) }),
  timeoutMs: 1_000, idempotent: false,
  async execute({ word }) {
    return { meaning: `meaning of ${word}` };
  },
});

const hang = defineTool({
  name: "hang",
  description: "Never returns",
  schema: z.object({}),
  timeoutMs: 60_000, idempotent: false,
  execute: () => new Promise(() => {}),
});

const LIMITS: AgentLimits = {
  maxSteps: 4,
  deadlineMs: 5_000,
  tokenBudget: 16_000,
  maxToolCallsPerStep: 3,
  maxModelRetries: 1,
  retryBaseDelayMs: 0,
};

function deps(script: Step[], limits: Partial<AgentLimits> = {}): AgentDependencies & {
  requests: ChatRequest[];
} {
  const { model, requests } = scriptedModel(script);
  return {
    model,
    requests,
    registry: new ToolRegistry([lookup, hang]),
    limits: { ...LIMITS, ...limits },
    random: () => 0.5,
  };
}

describe("runAgent: answering", () => {
  it("answers directly without tools in one step", async () => {
    const d = deps([answer("17 × 23 = 391")]);

    const result = await runAgent({ question: "What is 17 * 23?" }, d);

    expect(result).toMatchObject({
      stopReason: "answered",
      answer: "17 × 23 = 391",
      usage: { promptTokens: 500, outputTokens: 200, totalTokens: 700, turnsWithoutCounts: 0 },
    });
    expect(result.steps).toEqual([
      {
        step: 1,
        durationMs: expect.any(Number) as number,
        retries: 0,
        toolsOffered: true,
        promptTokens: 500,
        outputTokens: 200,
        thinkingLength: 100,
        toolCalls: [],
      },
    ]);
    expect(d.requests[0]?.messages).toEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "What is 17 * 23?" },
    ]);
    expect(d.requests[0]?.tools?.map((t) => t.name)).toEqual(["lookup", "hang"]);
    expect(d.requests[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("runs a tool, sends its result back and answers", async () => {
    const d = deps([tools(call("lookup", { word: "outbox" })), answer("It means X.")]);

    const result = await runAgent({ question: "What is outbox?" }, d);

    expect(result.stopReason).toBe("answered");
    expect(result.answer).toBe("It means X.");
    expect(result.steps.map((s) => s.toolCalls)).toEqual([
      [{ name: "lookup", outcome: "ok", durationMs: expect.any(Number) as number }],
      [],
    ]);
    expect(result.usage.totalTokens).toBe(1_400);
    expect(d.requests[1]?.messages.slice(2)).toEqual([
      { role: "assistant", content: "", toolCalls: [{ name: "lookup", arguments: { word: "outbox" } }] },
      {
        role: "tool",
        toolName: "lookup",
        content: JSON.stringify({ ok: true, result: { meaning: "meaning of outbox" } }),
      },
    ]);
  });

  it("returns invalid arguments to the model, which corrects itself", async () => {
    const d = deps([
      tools({ name: "lookup", ok: false, error: "arguments are not valid JSON (5 chars)" }),
      tools(call("lookup", { word: "" })),
      tools(call("lookup", { word: "cache" })),
      answer("Done."),
    ]);

    const result = await runAgent({ question: "q" }, d);

    expect(result.stopReason).toBe("answered");
    expect(result.steps.flatMap((s) => s.toolCalls.map((c) => c.outcome))).toEqual([
      "invalid_args",
      "invalid_args",
      "ok",
    ]);
    // The unparseable call is sent back with empty arguments (history must stay valid JSON).
    expect(d.requests[1]?.messages[2]).toEqual({
      role: "assistant",
      content: "",
      toolCalls: [{ name: "lookup", arguments: {} }],
    });
  });

  it("executes at most maxToolCallsPerStep calls and tells the model about the rest", async () => {
    const d = deps(
      [tools(call("lookup", { word: "a" }), call("lookup", { word: "b" }), call("lookup", { word: "c" })), answer("ok")],
      { maxToolCallsPerStep: 2 },
    );

    const result = await runAgent({ question: "q" }, d);

    expect(result.steps[0]?.toolCalls.map((c) => c.outcome)).toEqual(["ok", "ok", "skipped"]);
    const last = d.requests[1]?.messages.at(-1);
    expect(last).toMatchObject({ role: "tool", toolName: "lookup" });
    expect(JSON.parse((last as { content: string }).content)).toMatchObject({
      error: { code: "too_many_tool_calls" },
    });
  });

  it("bounds recorded tool names (model output)", async () => {
    const d = deps([tools(call("x".repeat(500), {})), answer("ok")]);

    const result = await runAgent({ question: "q" }, d);

    expect(result.steps[0]?.toolCalls[0]).toMatchObject({ outcome: "unknown_tool" });
    expect(result.steps[0]?.toolCalls[0]?.name).toHaveLength(64);
  });
});

describe("runAgent: limits", () => {
  it("offers no tools on the last step, so the model has to answer", async () => {
    const d = deps([tools(call("lookup", { word: "a" })), answer("final")], { maxSteps: 2 });

    const result = await runAgent({ question: "q" }, d);

    expect(result.stopReason).toBe("answered");
    expect(d.requests[0]?.tools).toBeDefined();
    expect(d.requests[1]?.tools).toBeUndefined();
    expect(result.steps.map((s) => s.toolsOffered)).toEqual([true, false]);
  });

  it("stops with max_steps when the model asks for tools on the last step anyway", async () => {
    const d = deps([tools(call("lookup", { word: "a" })), tools(call("lookup", { word: "b" }))], {
      maxSteps: 2,
    });

    const result = await runAgent({ question: "q" }, d);

    expect(result).toMatchObject({ stopReason: "max_steps", answer: null });
    // The call on the last step is not executed.
    expect(result.steps[1]?.toolCalls).toEqual([]);
  });

  it("stops with budget before a call once the token budget is used", async () => {
    const big = async () => turn({ toolCalls: [call("lookup", { word: "a" })], usage: { promptTokens: 900, outputTokens: 200 } });
    const d = deps([big, big, answer("never")], { tokenBudget: 2_000 });

    const result = await runAgent({ question: "q" }, d);

    expect(result.stopReason).toBe("budget");
    expect(d.requests).toHaveLength(2);
    expect(result.usage.totalTokens).toBe(2_200);
  });

  it("counts turns without token counts and reports the total as a lower bound", async () => {
    const d = deps([answer("ok", { usage: { promptTokens: null, outputTokens: 50 } })]);

    const result = await runAgent({ question: "q" }, d);

    expect(result.usage).toEqual({ promptTokens: 0, outputTokens: 50, totalTokens: 50, turnsWithoutCounts: 1 });
  });

  it.each([
    ["truncated output", { truncated: true, doneReason: "length" }],
    ["saturated context", { contextSaturated: true }],
  ])("stops with context_exhausted on %s, without trusting the turn", async (_name, flags) => {
    const d = deps([async () => turn({ content: "partial", toolCalls: [call("lookup", { word: "a" })], ...flags })]);

    const result = await runAgent({ question: "q" }, d);

    expect(result).toMatchObject({ stopReason: "context_exhausted", answer: null });
    expect(result.steps[0]?.toolCalls).toEqual([]);
  });
});

describe("runAgent: model errors", () => {
  const unavailable = () => new AgentModelError("unavailable", "Ollama chat failed: fetch failed", { retryable: true });

  it("retries a retryable model error once and continues", async () => {
    const d = deps([
      async () => {
        throw unavailable();
      },
      answer("recovered"),
    ]);

    const result = await runAgent({ question: "q" }, d);

    expect(result).toMatchObject({ stopReason: "answered", answer: "recovered" });
    expect(result.steps[0]?.retries).toBe(1);
  });

  it("stops with model_error when retries are used up (per run, not per step)", async () => {
    const fail = async (): Promise<ChatResult> => {
      throw unavailable();
    };
    const d = deps([fail, tools(call("lookup", { word: "a" })), fail]);

    const result = await runAgent({ question: "q" }, d);

    expect(result).toMatchObject({
      stopReason: "model_error",
      error: { kind: "unavailable", message: "Ollama chat failed: fetch failed", retryable: true },
    });
    expect(d.requests).toHaveLength(3);
  });

  it("does not retry a non-retryable model error", async () => {
    const d = deps([
      async () => {
        throw new AgentModelError("http", "Ollama chat failed: HTTP 404: model not found", {
          retryable: false,
          status: 404,
        });
      },
    ]);

    const result = await runAgent({ question: "q" }, d);

    expect(result).toMatchObject({ stopReason: "model_error", error: { kind: "http", retryable: false } });
    expect(d.requests).toHaveLength(1);
  });

  it("rethrows an unexpected error (a bug, not a model failure)", async () => {
    const d = deps([
      async () => {
        throw new RangeError("bug");
      },
    ]);

    await expect(runAgent({ question: "q" }, d)).rejects.toThrow(RangeError);
  });
});

describe("runAgent: deadline and cancellation", () => {
  /** Never resolves; rejects once the request's signal aborts (like fetch). */
  const pending: Step = (request) =>
    new Promise((_, reject) => {
      request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
    });

  it("stops with deadline when a model call outlives the run", async () => {
    const d = deps([pending], { deadlineMs: 30 });

    const result = await runAgent({ question: "q" }, d);

    expect(result.stopReason).toBe("deadline");
    expect(result.durationMs).toBeLessThan(1_000);
  });

  it("stops with deadline while a tool is running", async () => {
    const d = deps([tools(call("hang", {}))], { deadlineMs: 30 });

    const result = await runAgent({ question: "q" }, d);

    expect(result.stopReason).toBe("deadline");
  });

  it("stops with deadline during the retry backoff", async () => {
    const d = deps(
      [
        async () => {
          throw new AgentModelError("timeout", "Ollama chat timed out after 30000ms", { retryable: true });
        },
      ],
      { deadlineMs: 30, retryBaseDelayMs: 10_000 },
    );

    const result = await runAgent({ question: "q" }, d);

    expect(result.stopReason).toBe("deadline");
    expect(d.requests).toHaveLength(1);
  });

  it("stops with cancelled when the caller aborts", async () => {
    const controller = new AbortController();
    const d = deps([pending]);

    const run = runAgent({ question: "q", signal: controller.signal }, d);
    controller.abort(new Error("client disconnected"));

    expect((await run).stopReason).toBe("cancelled");
  });

  it("does not call the model when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const d = deps([answer("never")]);

    const result = await runAgent({ question: "q", signal: controller.signal }, d);

    expect(result.stopReason).toBe("cancelled");
    expect(d.requests).toHaveLength(0);
  });
});

describe("runAgent: tool timeout mid-loop (P8.8)", () => {
  // First call hangs past its timeout, the second answers: the shape of a KB search that
  // hits the 5 s tool timeout once (eval kbFault "slow-first").
  function flakyTool() {
    let calls = 0;
    return defineTool({
      name: "search",
      description: "Search once slowly",
      schema: z.object({ query: z.string() }),
      timeoutMs: 20, idempotent: false,
      execute: () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve({ passages: ["mandatory"] })),
    });
  }

  it("returns a structured, retryable timeout to the model; the loop goes on and the retry answers", async () => {
    const d = {
      ...deps([
        tools(call("search", { query: "mandatory flag" })),
        tools(call("search", { query: "mandatory flag" })),
        answer("Unroutable messages are dropped."),
      ]),
      registry: new ToolRegistry([flakyTool()]),
    };

    const result = await runAgent({ question: "What does mandatory do?" }, d);

    expect(result.stopReason).toBe("answered");
    expect(result.steps.map((s) => s.toolCalls.map((c) => c.outcome))).toEqual([["timeout"], ["ok"], []]);
    // What the model saw after step 1: the timeout as data, not a crash or an empty result.
    const afterTimeout = d.requests[1]?.messages.at(-1);
    expect(afterTimeout).toMatchObject({ role: "tool", toolName: "search" });
    expect(JSON.parse(afterTimeout?.content ?? "")).toEqual({
      ok: false,
      error: { code: "timeout", message: "Tool timed out after 20ms", retryable: true },
      note: TOOL_FAILURE_NOTE,
    });
  });

  it("a tool that always times out still ends the run with a model answer, not an error", async () => {
    const d = {
      ...deps([
        tools(call("hang", {})),
        answer("The search timed out, I couldn't retrieve the documentation."),
      ]),
      registry: new ToolRegistry([
        defineTool({ name: "hang", description: "x", schema: z.object({}), timeoutMs: 20, idempotent: false, execute: () => new Promise(() => {}) }),
      ]),
    };

    const result = await runAgent({ question: "q" }, d);

    expect(result.stopReason).toBe("answered");
    expect(result.steps[0]?.toolCalls).toMatchObject([{ name: "hang", outcome: "timeout" }]);
  });
});

describe("runAgent: streaming events (onEvent)", () => {
  /** A turn whose text is streamed through onContentDelta in the given pieces. */
  const streamedAnswer = (...pieces: string[]): Step => async (request) => {
    for (const piece of pieces) request.onContentDelta?.(piece);
    return turn({ content: pieces.join("") });
  };

  it("emits step → tool → step → deltas, and the result still carries the full answer", async () => {
    const d = deps([tools(call("lookup", { word: "heat" })), streamedAnswer("Heat ", "is a film.")]);
    const events: AgentRunEvent[] = [];

    const result = await runAgent({ question: "q", onEvent: (e) => events.push(e) }, d);

    expect(events).toEqual([
      { type: "step", step: 1 },
      { type: "tool", tool: "unknown" }, // "lookup" is not one of the production tool labels
      { type: "step", step: 2 },
      { type: "delta", text: "Heat " },
      { type: "delta", text: "is a film." },
    ]);
    expect(result.answer).toBe("Heat is a film.");
    // Streaming is requested from the model only when someone listens.
    expect(d.requests.every((r) => typeof r.onContentDelta === "function")).toBe(true);
  });

  it("a retried model call starts with a new step event (the client drops the partial text)", async () => {
    const d = deps([
      async (request) => {
        request.onContentDelta?.("partial");
        throw new AgentModelError("unavailable", "Ollama chat stream failed: crash", { retryable: true });
      },
      streamedAnswer("whole"),
    ]);
    const events: AgentRunEvent[] = [];

    const result = await runAgent({ question: "q", onEvent: (e) => events.push(e) }, d);

    expect(events).toEqual([
      { type: "step", step: 1 },
      { type: "delta", text: "partial" },
      { type: "step", step: 1 },
      { type: "delta", text: "whole" },
    ]);
    expect(result.answer).toBe("whole");
  });

  it("without onEvent the model is not asked to stream", async () => {
    const d = deps([answer("x")]);
    await runAgent({ question: "q" }, d);
    expect(d.requests[0]!.onContentDelta).toBeUndefined();
  });
});

describe("runAgent: per-run thinking", () => {
  it.each([
    [true, true],
    [false, false],
  ])("think=%s goes to every model call", async (think, expected) => {
    const d = deps([tools(call("lookup", { word: "heat" })), answer("done")]);

    await runAgent({ question: "q", think }, d);

    expect(d.requests.map((r) => r.think)).toEqual([expected, expected]);
  });

  it("without think the client's server-side mode applies (no override sent)", async () => {
    const d = deps([answer("x")]);
    await runAgent({ question: "q" }, d);
    expect("think" in d.requests[0]!).toBe(false);
  });
});
