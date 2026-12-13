import { describe, expect, it } from "vitest";
import { AgentModelError } from "./agent.errors.ts";
import {
  OllamaChatClient,
  parseToolCall,
  type ChatMessage,
  type OllamaChatClientOptions,
  type ToolDefinition,
} from "./ollama-chat-client.ts";

// Only the HTTP transport is replaced (injected `fetch`); request building, timeout,
// cancellation, response validation and error mapping stay real. The fake is a plain
// function, not vi.fn(): Vitest spies attach handlers to returned promises and would hide
// unhandled rejections.

interface Call {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

function fakeFetch(respond: (call: Call) => Promise<Response>) {
  const calls: Call[] = [];
  const impl = ((url: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = {
      url: String(url),
      init,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { impl, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Never resolves; rejects with the signal's reason once the request signal aborts. */
function pendingUntilAborted({ init }: Call): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init.signal as AbortSignal;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** A response shaped like Ollama 0.x /api/chat with stream: false. */
function ollamaResponse(overrides: Record<string, unknown> = {}, message: Record<string, unknown> = {}) {
  return {
    model: "qwen3:8b",
    created_at: "2026-12-04T08:00:00Z",
    message: { role: "assistant", content: "", ...message },
    done: true,
    done_reason: "stop",
    total_duration: 8_392_856_708,
    load_duration: 1_246_542,
    prompt_eval_count: 477,
    eval_count: 226,
    eval_duration: 8_175_891_000,
    ...overrides,
  };
}

function client(
  respond: (call: Call) => Promise<Response>,
  options: Partial<Omit<OllamaChatClientOptions, "fetch">> = {},
) {
  const fetch = fakeFetch(respond);
  return {
    calls: fetch.calls,
    client: new OllamaChatClient({
      url: "http://ollama.test:11434/",
      model: "qwen3:8b",
      think: "on",
      timeoutMs: 1_000,
      numCtx: 8_192,
      fetch: fetch.impl,
      ...options,
    }),
  };
}

const TOOLS: ToolDefinition[] = [
  {
    name: "getMovie",
    description: "Get one movie by id",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
];

const USER: ChatMessage[] = [
  { role: "system", content: "You are a movies assistant." },
  { role: "user", content: "Show movie 3f1c" },
];

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("OllamaChatClient request", () => {
  it("posts a non-streaming chat with tools, think and num_ctx", async () => {
    const { client: c, calls } = client(async () => json(200, ollamaResponse()));

    await c.chat({ messages: USER, tools: TOOLS });

    expect(calls).toHaveLength(1);
    const [call] = calls as [Call];
    expect(call.url).toBe("http://ollama.test:11434/api/chat");
    expect(call.init.method).toBe("POST");
    expect(call.body).toEqual({
      model: "qwen3:8b",
      stream: false,
      messages: [
        { role: "system", content: "You are a movies assistant." },
        { role: "user", content: "Show movie 3f1c" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "getMovie",
            description: "Get one movie by id",
            parameters: TOOLS[0]?.parameters,
          },
        },
      ],
      think: true,
      options: { num_ctx: 8_192 },
    });
  });

  it.each([
    ["off", true, true],
    ["on", false, false],
    ["omit", true, true],
  ] as const)("a per-call think overrides the client mode (%s → request %s → %s)", async (mode, override, expected) => {
    const { client: c, calls } = client(async () => json(200, ollamaResponse()), { think: mode });

    await c.chat({ messages: USER, think: override });

    expect((calls[0] as Call).body["think"]).toBe(expected);
  });

  it.each([
    ["off", false],
    ["omit", undefined],
  ] as const)("think=%s sends think=%s", async (think, expected) => {
    const { client: c, calls } = client(async () => json(200, ollamaResponse()), { think });

    await c.chat({ messages: USER });

    const body = (calls[0] as Call).body;
    expect(body["think"]).toBe(expected);
    expect("think" in body).toBe(expected !== undefined);
    // No tools declared → no `tools` field at all.
    expect("tools" in body).toBe(false);
  });

  it("sends the tool-call history in Ollama's shape", async () => {
    const { client: c, calls } = client(async () => json(200, ollamaResponse()));

    await c.chat({
      messages: [
        ...USER,
        { role: "assistant", content: "", toolCalls: [{ name: "getMovie", arguments: { id: "3f1c" } }] },
        { role: "tool", toolName: "getMovie", content: '{"found":false}' },
        { role: "assistant", content: "Not found." },
      ],
    });

    expect((calls[0] as Call).body["messages"]).toEqual([
      { role: "system", content: "You are a movies assistant." },
      { role: "user", content: "Show movie 3f1c" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "getMovie", arguments: { id: "3f1c" } } }],
      },
      { role: "tool", tool_name: "getMovie", content: '{"found":false}' },
      { role: "assistant", content: "Not found." },
    ]);
  });
});

describe("OllamaChatClient response", () => {
  it("returns tool calls, token usage and durations; drops the thinking text", async () => {
    const { client: c } = client(async () =>
      json(
        200,
        ollamaResponse(
          {},
          {
            thinking: "The user wants a movie by id, so getMovie.",
            tool_calls: [{ function: { name: "getMovie", arguments: { id: "3f1c" } } }],
          },
        ),
      ),
    );

    const result = await c.chat({ messages: USER, tools: TOOLS });

    expect(result).toEqual({
      content: "",
      toolCalls: [{ name: "getMovie", ok: true, arguments: { id: "3f1c" } }],
      doneReason: "stop",
      truncated: false,
      contextSaturated: false,
      thinkingLength: "The user wants a movie by id, so getMovie.".length,
      usage: { promptTokens: 477, outputTokens: 226 },
      durations: {
        wallMs: expect.any(Number) as number,
        totalMs: 8_392.856708,
        loadMs: 1.246542,
      },
    });
    expect(JSON.stringify(result)).not.toContain("so getMovie");
  });

  it("returns a plain answer without tool calls", async () => {
    const { client: c } = client(async () =>
      json(200, ollamaResponse({}, { content: "12 × 12 = 144" })),
    );

    const result = await c.chat({ messages: USER, tools: TOOLS });

    expect(result.content).toBe("12 × 12 = 144");
    expect(result.toolCalls).toEqual([]);
    expect(result.thinkingLength).toBe(0);
  });

  it("parses string arguments and reports unparseable ones without their text", async () => {
    const { client: c } = client(async () =>
      json(
        200,
        ollamaResponse(
          {},
          {
            tool_calls: [
              { function: { name: "getMovie", arguments: '{"id":"3f1c"}' } },
              { function: { name: "listMovies", arguments: "{limit: 3, secret" } },
            ],
          },
        ),
      ),
    );

    const { toolCalls } = await c.chat({ messages: USER, tools: TOOLS });

    expect(toolCalls).toEqual([
      { name: "getMovie", ok: true, arguments: { id: "3f1c" } },
      { name: "listMovies", ok: false, error: "arguments are not valid JSON (17 chars)" },
    ]);
  });

  it("marks output cut by the length limit as truncated", async () => {
    const { client: c } = client(async () =>
      json(200, ollamaResponse({ done_reason: "length" }, { content: "The outbox relay" })),
    );

    const result = await c.chat({ messages: USER });

    expect(result.truncated).toBe(true);
    expect(result.doneReason).toBe("length");
  });

  it("marks a turn that filled num_ctx as context-saturated", async () => {
    const { client: c } = client(
      async () => json(200, ollamaResponse({ prompt_eval_count: 3_900, eval_count: 196 })),
      { numCtx: 4_096 },
    );

    expect((await c.chat({ messages: USER })).contextSaturated).toBe(true);
  });

  it("keeps missing token counts as null (prompt served from Ollama's cache)", async () => {
    const response = ollamaResponse();
    delete (response as Partial<typeof response>).prompt_eval_count;
    const { client: c } = client(async () => json(200, response));

    const result = await c.chat({ messages: USER });

    expect(result.usage).toEqual({ promptTokens: null, outputTokens: 226 });
    expect(result.contextSaturated).toBe(false);
  });
});

describe("OllamaChatClient errors", () => {
  it.each([
    [404, "model \"qwen3:8b\" not found, try pulling it first", false],
    [400, "registry.ollama.ai/library/gemma:2b does not support tools", false],
    [500, "llama runner process has terminated", true],
    [503, "server busy", true],
    [429, "too many requests", true],
  ])("HTTP %i → typed error, retryable=%s", async (status, message, retryable) => {
    const { client: c } = client(async () => json(status, { error: message }));

    const error = await rejection(c.chat({ messages: USER }));

    expect(error).toBeInstanceOf(AgentModelError);
    expect(error).toMatchObject({ kind: "http", status, retryable });
    expect((error as Error).message).toBe(`Ollama chat failed: HTTP ${status}: ${message}`);
  });

  it("bounds the upstream error detail", async () => {
    const { client: c } = client(async () => json(500, { error: "x".repeat(5_000) }));

    const error = (await rejection(c.chat({ messages: USER }))) as Error;

    expect(error.message.length).toBeLessThan(300);
  });

  it("maps a refused connection to a retryable 'unavailable' error", async () => {
    const { client: c } = client(async () => {
      throw new TypeError("fetch failed");
    });

    const error = await rejection(c.chat({ messages: USER }));

    expect(error).toBeInstanceOf(AgentModelError);
    expect(error).toMatchObject({ kind: "unavailable", retryable: true });
  });

  it("maps the per-turn timeout to a retryable 'timeout' error", async () => {
    const { client: c } = client(pendingUntilAborted, { timeoutMs: 20 });

    const error = await rejection(c.chat({ messages: USER }));

    expect(error).toBeInstanceOf(AgentModelError);
    expect(error).toMatchObject({ kind: "timeout", retryable: true });
    expect((error as Error).message).toBe("Ollama chat timed out after 20ms");
  });

  it("rethrows the caller's cancellation as is, not as a model error", async () => {
    const { client: c } = client(pendingUntilAborted, { timeoutMs: 5_000 });
    const controller = new AbortController();
    const reason = new Error("deadline");

    const pending = rejection(c.chat({ messages: USER, signal: controller.signal }));
    controller.abort(reason);

    expect(await pending).toBe(reason);
  });

  it("does not call Ollama when the signal is already aborted", async () => {
    const { client: c, calls } = client(async () => json(200, ollamaResponse()));
    const controller = new AbortController();
    controller.abort(new Error("shutdown"));

    await expect(c.chat({ messages: USER, signal: controller.signal })).rejects.toThrow("shutdown");
    expect(calls).toHaveLength(0);
  });

  it("rejects a 200 with invalid JSON as a non-retryable invalid response", async () => {
    const { client: c } = client(async () => new Response("{not json", { status: 200 }));

    const error = await rejection(c.chat({ messages: USER }));

    expect(error).toMatchObject({ kind: "invalid_response", retryable: false });
  });

  it.each([
    ["no message", { done: true }],
    ["error body with 200", { error: "unexpected EOF" }],
    ["tool call without a name", ollamaResponse({}, { tool_calls: [{ function: { arguments: {} } }] })],
    ["negative token count", ollamaResponse({ eval_count: -1 })],
  ])("rejects a 200 with %s as a non-retryable invalid response", async (_name, body) => {
    const { client: c } = client(async () => json(200, body));

    const error = await rejection(c.chat({ messages: USER }));

    expect(error).toBeInstanceOf(AgentModelError);
    expect(error).toMatchObject({ kind: "invalid_response", retryable: false });
    expect((error as Error).message).toMatch(/^Unexpected Ollama chat response: /);
  });
});

describe("parseToolCall", () => {
  it("passes non-string arguments through for the registry to validate", () => {
    expect(parseToolCall("listMovies", null)).toEqual({ name: "listMovies", ok: true, arguments: null });
    expect(parseToolCall("listMovies", [1])).toEqual({ name: "listMovies", ok: true, arguments: [1] });
  });
});

describe("OllamaChatClient streaming (onContentDelta)", () => {
  const MESSAGES: ChatMessage[] = [{ role: "user", content: "Hi" }];

  /** NDJSON body delivered in the given raw pieces (a line may be split across pieces). */
  function streamed(pieces: string[]): Response {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(encoder.encode(piece));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "application/x-ndjson" } },
    );
  }

  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  const doneLine = line({
    message: { role: "assistant", content: "" },
    done: true,
    done_reason: "stop",
    prompt_eval_count: 40,
    eval_count: 7,
  });

  it("sends stream: true, emits text deltas in order and returns the assembled turn", async () => {
    const first = line({ message: { role: "assistant", content: "", thinking: "hmm" }, done: false });
    const hello = line({ message: { role: "assistant", content: "Hel" }, done: false });
    const world = line({ message: { role: "assistant", content: "lo!" }, done: false });
    // "Hel" line split in the middle of the JSON: must still be parsed once complete.
    const { client: chat, calls } = client(async () =>
      streamed([first, hello.slice(0, 10), hello.slice(10) + world, doneLine]),
    );
    const deltas: string[] = [];

    const result = await chat.chat({ messages: MESSAGES, onContentDelta: (text) => deltas.push(text) });

    expect(calls[0]!.body.stream).toBe(true);
    expect(deltas).toEqual(["Hel", "lo!"]);
    expect(result.content).toBe("Hello!");
    expect(result.thinkingLength).toBe(3);
    expect(result.usage).toEqual({ promptTokens: 40, outputTokens: 7 });
    expect(result.doneReason).toBe("stop");
  });

  it("collects tool calls from the stream (no text delta for them)", async () => {
    const call = line({
      message: { role: "assistant", content: "", tool_calls: [{ function: { name: "listMovies", arguments: { limit: 3 } } }] },
      done: false,
    });
    const { client: chat } = client(async () => streamed([call, doneLine]));
    const deltas: string[] = [];

    const result = await chat.chat({ messages: MESSAGES, tools: TOOLS, onContentDelta: (t) => deltas.push(t) });

    expect(deltas).toEqual([]);
    expect(result.toolCalls).toEqual([{ name: "listMovies", ok: true, arguments: { limit: 3 } }]);
  });

  it("keeps stream: false without a callback", async () => {
    const { client: chat, calls } = client(async () => json(200, ollamaResponse({}, { content: "x" })));
    await chat.chat({ messages: MESSAGES });
    expect(calls[0]!.body.stream).toBe(false);
  });

  it("an error line after the 200 is a retryable model error", async () => {
    const { client: chat } = client(async () =>
      streamed([line({ message: { content: "par" }, done: false }), line({ error: "runner crashed" })]),
    );

    const error = await chat.chat({ messages: MESSAGES, onContentDelta: () => {} }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AgentModelError);
    expect((error as AgentModelError).retryable).toBe(true);
    expect((error as AgentModelError).message).toContain("runner crashed");
  });

  it("a stream that ends without done is a retryable model error", async () => {
    const { client: chat } = client(async () => streamed([line({ message: { content: "cut" }, done: false })]));

    const error = await chat.chat({ messages: MESSAGES, onContentDelta: () => {} }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AgentModelError);
    expect((error as AgentModelError).retryable).toBe(true);
  });

  it("a malformed line is a non-retryable invalid_response", async () => {
    const { client: chat } = client(async () => streamed(["not json\n"]));

    const error = await chat.chat({ messages: MESSAGES, onContentDelta: () => {} }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AgentModelError);
    expect((error as AgentModelError).kind).toBe("invalid_response");
    expect((error as AgentModelError).retryable).toBe(false);
  });
});
