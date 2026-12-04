import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  agentModelCallDuration,
  agentRunDuration,
  agentRunSteps,
  agentRunsTotal,
  agentTokensTotal,
  agentToolCallsTotal,
} from "../../infrastructure/metrics.ts";
import { metricValue } from "../../test/metric-value.ts";
import { installTestTracing } from "../../test/otel-test-context.ts";
import { AgentModelError } from "./agent.errors.ts";
import { runAgent, type AgentDependencies } from "./agent-loop.ts";
import type { ChatRequest, ChatResult, ParsedToolCall } from "./ollama-chat-client.ts";
import { defineTool, ToolRegistry } from "./tool-registry.ts";

// Spans, metrics and logs of real runs (scripted model, real loop and registry). Metrics are
// process-global: assertions compare before/after deltas.

const tracing = installTestTracing();
afterAll(() => tracing.teardown());
beforeEach(() => tracing.reset());

const QUESTION = "SECRET-QUESTION what is the outbox?";
const TOOL_RESULT = "SECRET-RESULT passage text";
const ANSWER = "SECRET-ANSWER it is a table";

function turn(overrides: Partial<ChatResult> = {}): ChatResult {
  return {
    content: "",
    toolCalls: [],
    doneReason: "stop",
    truncated: false,
    contextSaturated: false,
    thinkingLength: 120,
    usage: { promptTokens: 500, outputTokens: 200 },
    durations: { wallMs: 1, totalMs: 1, loadMs: 0 },
    ...overrides,
  };
}

const call = (name: string, args: unknown): ParsedToolCall => ({ name, ok: true, arguments: args });

type Step = () => Promise<ChatResult>;

interface LogLine {
  level: "info" | "warn";
  fields: Record<string, unknown>;
  message: string;
}

function setup(
  script: Step[],
  toolImpl?: () => Promise<unknown>,
  toolOptions: { idempotent?: boolean; timeoutMs?: number } = {},
) {
  let calls = 0;
  const logs: LogLine[] = [];
  const lookup = defineTool({
    name: "searchKnowledgeBase",
    description: "kb",
    schema: z.object({ query: z.string() }),
    timeoutMs: toolOptions.timeoutMs ?? 1_000,
    idempotent: toolOptions.idempotent ?? false,
    execute: toolImpl ?? (async () => ({ passages: [TOOL_RESULT] })),
  });
  const deps: AgentDependencies = {
    model: {
      model: "qwen3:8b",
      async chat(_request: ChatRequest) {
        const step = script[calls++];
        if (!step) throw new Error("unexpected model call");
        return step();
      },
    },
    registry: new ToolRegistry([lookup], { retryDelayMs: 0 }),
    limits: {
      maxSteps: 4,
      deadlineMs: 5_000,
      tokenBudget: 16_000,
      maxToolCallsPerStep: 1,
      maxModelRetries: 1,
      retryBaseDelayMs: 0,
    },
    log: {
      info: ((fields: Record<string, unknown>, message: string) =>
        logs.push({ level: "info", fields, message })) as never,
      warn: ((fields: Record<string, unknown>, message: string) =>
        logs.push({ level: "warn", fields, message })) as never,
    },
    random: () => 0,
  };
  return { deps, logs };
}

const byName = (spans: ReadableSpan[], name: string) => spans.filter((s) => s.name === name);
const parentId = (span: ReadableSpan | undefined) => span?.parentSpanContext?.spanId;

describe("agent spans", () => {
  it("builds invoke_agent → chat / execute_tool with GenAI attributes", async () => {
    const { deps } = setup([
      async () => turn({ toolCalls: [call("searchKnowledgeBase", { query: QUESTION })] }),
      async () => turn({ content: ANSWER, usage: { promptTokens: 900, outputTokens: 300 } }),
    ]);

    const result = await runAgent({ question: QUESTION }, deps);
    expect(result.stopReason).toBe("answered");

    const spans = tracing.spans();
    const [invoke] = byName(spans, "invoke_agent movies-agent");
    const chats = byName(spans, "chat qwen3:8b");
    const [tool] = byName(spans, "execute_tool searchKnowledgeBase");

    expect(invoke?.kind).toBe(SpanKind.INTERNAL);
    expect(invoke?.attributes).toEqual({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "movies-agent",
      "gen_ai.provider.name": "ollama",
      "gen_ai.request.model": "qwen3:8b",
      "agent.stop_reason": "answered",
      "agent.steps": 2,
      "gen_ai.usage.input_tokens": 1_400,
      "gen_ai.usage.output_tokens": 500,
    });
    expect(invoke?.status.code).toBe(SpanStatusCode.UNSET);

    expect(chats).toHaveLength(2);
    expect(chats[0]?.kind).toBe(SpanKind.CLIENT);
    expect(chats[0]?.attributes).toEqual({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "ollama",
      "gen_ai.request.model": "qwen3:8b",
      "agent.step": 1,
      "gen_ai.response.finish_reasons": ["stop"],
      "agent.tool_calls": 1,
      "agent.thinking_length": 120,
      "gen_ai.usage.input_tokens": 500,
      "gen_ai.usage.output_tokens": 200,
    });
    expect(tool?.attributes).toEqual({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "searchKnowledgeBase",
      "gen_ai.tool.type": "function",
      "agent.tool.outcome": "ok",
    });

    const invokeId = invoke?.spanContext().spanId;
    expect(chats.map(parentId)).toEqual([invokeId, invokeId]);
    expect(parentId(tool)).toBe(invokeId);
  });

  it("never puts the question, tool results or the answer on spans", async () => {
    const { deps } = setup([
      async () => turn({ toolCalls: [call("searchKnowledgeBase", { query: QUESTION })] }),
      async () => turn({ content: ANSWER }),
    ]);

    await runAgent({ question: QUESTION }, deps);

    const dump = JSON.stringify(
      tracing.spans().map((s) => ({ name: s.name, attributes: s.attributes, events: s.events })),
    );
    expect(dump).not.toMatch(/SECRET-/);
  });

  it("one chat span per attempt: a failed attempt is ERROR with error.type, the retry ok", async () => {
    const { deps } = setup([
      async () => {
        throw new AgentModelError("timeout", "Ollama chat timed out after 45000ms", { retryable: true });
      },
      async () => turn({ content: ANSWER }),
    ]);

    await runAgent({ question: QUESTION }, deps);

    const chats = byName(tracing.spans(), "chat qwen3:8b");
    expect(chats.map((s) => s.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
    expect(chats[0]?.attributes["error.type"]).toBe("timeout");
  });

  it("marks a run that didn't answer as ERROR with error.type = stop reason", async () => {
    const { deps } = setup([
      async () => {
        throw new AgentModelError("http", "Ollama chat failed: HTTP 404", { retryable: false, status: 404 });
      },
    ]);

    await runAgent({ question: QUESTION }, deps);

    const [invoke] = byName(tracing.spans(), "invoke_agent movies-agent");
    expect(invoke?.status.code).toBe(SpanStatusCode.ERROR);
    expect(invoke?.attributes["error.type"]).toBe("model_error");
  });

  it("keeps a caller's cancellation UNSET with the abort reason", async () => {
    const controller = new AbortController();
    const { deps } = setup([
      () =>
        new Promise<ChatResult>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason));
        }),
    ]);

    const run = runAgent({ question: QUESTION, signal: controller.signal }, deps);
    controller.abort(new Error("client disconnected"));
    await run;

    const spans = tracing.spans();
    const [chat] = byName(spans, "chat qwen3:8b");
    const [invoke] = byName(spans, "invoke_agent movies-agent");
    expect(chat?.status.code).toBe(SpanStatusCode.UNSET);
    expect(chat?.attributes["agent.abort_reason"]).toBe("cancelled");
    expect(invoke?.status.code).toBe(SpanStatusCode.UNSET);
    expect(invoke?.attributes["agent.stop_reason"]).toBe("cancelled");
  });

  it("marks a failed tool call ERROR; an invalid call by the model stays UNSET", async () => {
    const { deps } = setup(
      [
        async () => turn({ toolCalls: [call("searchKnowledgeBase", { wrong: 1 })] }),
        async () => turn({ toolCalls: [call("searchKnowledgeBase", { query: "x" })] }),
        async () => turn({ content: ANSWER }),
      ],
      async () => {
        throw new Error("qdrant down");
      },
    );

    await runAgent({ question: QUESTION }, deps);

    const tools = byName(tracing.spans(), "execute_tool searchKnowledgeBase");
    expect(tools.map((s) => s.attributes["agent.tool.outcome"])).toEqual(["invalid_args", "error"]);
    expect(tools.map((s) => s.status.code)).toEqual([SpanStatusCode.UNSET, SpanStatusCode.ERROR]);
  });
});

describe("agent metrics", () => {
  it("counts runs, steps, tokens, model calls and tool calls with bounded labels", async () => {
    const before = {
      answered: await metricValue(agentRunsTotal, { stop_reason: "answered" }),
      duration: await metricValue(agentRunDuration, { stop_reason: "answered" }, "_count"),
      steps: await metricValue(agentRunSteps, {}, "_sum"),
      input: await metricValue(agentTokensTotal, { type: "input" }),
      output: await metricValue(agentTokensTotal, { type: "output" }),
      chatOk: await metricValue(agentModelCallDuration, { outcome: "ok" }, "_count"),
      chatTimeout: await metricValue(agentModelCallDuration, { outcome: "timeout" }, "_count"),
      kbOk: await metricValue(agentToolCallsTotal, { tool: "searchKnowledgeBase", outcome: "ok" }),
      unknown: await metricValue(agentToolCallsTotal, { tool: "unknown", outcome: "unknown_tool" }),
      skipped: await metricValue(agentToolCallsTotal, { tool: "searchKnowledgeBase", outcome: "skipped" }),
    };
    const { deps } = setup([
      async () => {
        throw new AgentModelError("timeout", "Ollama chat timed out after 45000ms", { retryable: true });
      },
      // Cap is 1 per step: the second call is skipped.
      async () =>
        turn({
          toolCalls: [call("searchKnowledgeBase", { query: "a" }), call("searchKnowledgeBase", { query: "b" })],
        }),
      async () => turn({ toolCalls: [call("dropTables", {})] }),
      async () => turn({ content: ANSWER }),
    ]);

    await runAgent({ question: QUESTION }, deps);

    expect(await metricValue(agentRunsTotal, { stop_reason: "answered" })).toBe(before.answered + 1);
    expect(await metricValue(agentRunDuration, { stop_reason: "answered" }, "_count")).toBe(before.duration + 1);
    expect(await metricValue(agentRunSteps, {}, "_sum")).toBe(before.steps + 3);
    expect(await metricValue(agentTokensTotal, { type: "input" })).toBe(before.input + 1_500);
    expect(await metricValue(agentTokensTotal, { type: "output" })).toBe(before.output + 600);
    expect(await metricValue(agentModelCallDuration, { outcome: "ok" }, "_count")).toBe(before.chatOk + 3);
    expect(await metricValue(agentModelCallDuration, { outcome: "timeout" }, "_count")).toBe(before.chatTimeout + 1);
    expect(await metricValue(agentToolCallsTotal, { tool: "searchKnowledgeBase", outcome: "ok" })).toBe(before.kbOk + 1);
    expect(await metricValue(agentToolCallsTotal, { tool: "searchKnowledgeBase", outcome: "skipped" })).toBe(
      before.skipped + 1,
    );
    expect(await metricValue(agentToolCallsTotal, { tool: "unknown", outcome: "unknown_tool" })).toBe(
      before.unknown + 1,
    );

    const { values } = await agentToolCallsTotal.get();
    expect(values.some((v) => v.labels["tool"] === "dropTables")).toBe(false);
  });
});

describe("agent logs", () => {
  it("logs a run summary and failures without user data", async () => {
    const { deps, logs } = setup(
      [
        async () => {
          throw new AgentModelError("unavailable", "Ollama chat failed: fetch failed", { retryable: true });
        },
        async () => turn({ toolCalls: [call("searchKnowledgeBase", { query: QUESTION })] }),
        async () => turn({ content: ANSWER }),
      ],
      async () => {
        throw new Error("connect ECONNREFUSED qdrant");
      },
    );

    await runAgent({ question: QUESTION }, deps);

    expect(logs.map((l) => [l.level, l.message])).toEqual([
      ["warn", "Agent model call failed"],
      ["warn", "Agent tool call failed"],
      ["info", "Agent run finished"],
    ]);
    expect(logs[1]?.fields).toMatchObject({ step: 1, tool: "searchKnowledgeBase", outcome: "error" });
    expect((logs[1]?.fields["err"] as Error).message).toBe("connect ECONNREFUSED qdrant");
    expect(logs[2]?.fields).toMatchObject({
      stopReason: "answered",
      steps: 2,
      promptTokens: 1_000,
      outputTokens: 400,
      toolCalls: ["searchKnowledgeBase:error"],
    });
    expect(JSON.stringify(logs.map((l) => ({ ...l.fields, err: undefined })))).not.toMatch(/SECRET-/);
  });
});

describe("tool retry telemetry (P8.8)", () => {
  it("a recovered call: one execute_tool span, ok, agent.tool.attempts 2, a warn log, metric ok", async () => {
    let toolCalls = 0;
    const before = await metricValue(agentToolCallsTotal, { tool: "searchKnowledgeBase", outcome: "ok" });
    const { deps, logs } = setup(
      [async () => turn({ toolCalls: [call("searchKnowledgeBase", { query: "q" })] }), async () => turn({ content: ANSWER })],
      () => (++toolCalls === 1 ? new Promise(() => {}) : Promise.resolve({ passages: [TOOL_RESULT] })),
      { idempotent: true, timeoutMs: 20 },
    );

    const result = await runAgent({ question: QUESTION }, deps);

    expect(result.stopReason).toBe("answered");
    const tools = byName(tracing.spans(), "execute_tool searchKnowledgeBase");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.attributes).toMatchObject({ "agent.tool.outcome": "ok", "agent.tool.attempts": 2 });
    expect(tools[0]?.status.code).toBe(SpanStatusCode.UNSET);
    expect(await metricValue(agentToolCallsTotal, { tool: "searchKnowledgeBase", outcome: "ok" })).toBe(before + 1);
    expect(logs.filter((l) => l.level === "warn")).toEqual([
      { level: "warn", fields: { step: 1, tool: "searchKnowledgeBase", attempts: 2 }, message: "Agent tool call recovered after a retry" },
    ]);
  });

  it("a call without a retry has no attempts attribute", async () => {
    const { deps } = setup([
      async () => turn({ toolCalls: [call("searchKnowledgeBase", { query: "q" })] }),
      async () => turn({ content: ANSWER }),
    ]);

    await runAgent({ question: QUESTION }, deps);

    const [tool] = byName(tracing.spans(), "execute_tool searchKnowledgeBase");
    expect(tool?.attributes).not.toHaveProperty("agent.tool.attempts");
  });
});
