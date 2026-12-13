import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// HTTP-level test of POST /v1/agent/ask (P8.6): real app, router, Zod validation, rate-limit
// middleware, concurrency gate, request signal and status mapping. Replaced: runAgent (the
// loop has its own unit tests; Ollama is never reached), PG/Redis/logger. Needs local port
// binding (supertest): run by the owner (`npx vitest run src/routes/agent.test.ts`).

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));

// Fake Redis reply of the limiter's Lua script: {allowed, retryAfterMs, client, global}.
const { sendCommand } = vi.hoisted(() => ({ sendCommand: vi.fn() }));

vi.mock("../infrastructure/redis.ts", () => ({
  REDIS: {
    client: { sendCommand },
    getMoviesListVersion: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
    invalidateMoviesList: vi.fn(),
  },
}));

const { runAgent } = vi.hoisted(() => ({ runAgent: vi.fn() }));

vi.mock("../modules/agent/agent-loop.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../modules/agent/agent-loop.ts")>()),
  runAgent,
}));

// P12.4: protected routes need a session; the mocked AuthService maps the test cookie to an
// admin (401/403/CSRF per route: route-protection.test.ts).
vi.mock("../modules/auth/auth.service.ts", async () => {
  const { TEST_ADMIN } = await import("../test/http-auth.ts");
  return { authService: { authenticate: async () => TEST_ADMIN } };
});

const { app } = await import("../app.ts");
const { signedIn } = await import("../test/http-auth.ts");
const api = signedIn(app);
const { metricValue } = await import("../test/metric-value.ts");
const { agentBusyRejectionsTotal, rateLimitDecisionsTotal } = await import("../infrastructure/metrics.ts");

const PATH = "/v1/agent/ask";

type RunResult = import("../modules/agent/agent-loop.ts").AgentRunResult;

const answered: RunResult = {
  stopReason: "answered",
  answer: "The newest movie is Golden Code 42.",
  steps: [
    {
      step: 1,
      durationMs: 9_000,
      retries: 0,
      toolsOffered: true,
      promptTokens: 573,
      outputTokens: 262,
      thinkingLength: 924,
      toolCalls: [{ name: "listMovies", outcome: "ok", durationMs: 12 }],
    },
  ],
  usage: { promptTokens: 1_253, outputTokens: 842, totalTokens: 2_095, turnsWithoutCounts: 0 },
  durationMs: 24_301,
};

beforeEach(() => {
  runAgent.mockReset();
  sendCommand.mockReset();
  sendCommand.mockResolvedValue([1, 0, 5, 19]);
  runAgent.mockResolvedValue(answered);
});

describe("POST /v1/agent/ask", () => {
  it("answers 200 with the public shape; the loop gets the trimmed question and a signal", async () => {
    const response = await api.post(PATH).send({ question: "  Show the newest movie  " });

    expect(response.status).toBe(200);
    expect(response.headers["x-request-id"]).toBeDefined();
    expect(response.body).toEqual({
      data: {
        answer: "The newest movie is Golden Code 42.",
        stopReason: "answered",
        model: "qwen3:8b",
        steps: 1,
        toolCalls: [{ tool: "listMovies", outcome: "ok" }],
        usage: { inputTokens: 1_253, outputTokens: 842 },
        durationMs: 24_301,
      },
    });
    const [input, deps] = runAgent.mock.calls[0] as [{ question: string; signal: AbortSignal }, { log?: unknown }];
    expect(input.question).toBe("Show the newest movie");
    expect(input.signal).toBeInstanceOf(AbortSignal);
    expect(deps.log).toBeDefined();
  });

  it("answers 200 with answer null when the run stopped on a limit", async () => {
    runAgent.mockResolvedValue({ ...answered, stopReason: "budget", answer: null });

    const response = await api.post(PATH).send({ question: "q" });

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ answer: null, stopReason: "budget" });
  });

  it.each([
    ["omitted → server default (no override)", {}, undefined],
    ["true → thinking for this run", { think: true }, true],
    ["false", { think: false }, false],
  ])("think %s is passed to the run", async (_name, extra, expected) => {
    await api.post(PATH).send({ question: "q", ...extra });

    const input = runAgent.mock.calls[0]![0] as { think?: boolean };
    expect(input.think).toBe(expected);
    expect("think" in input).toBe(expected !== undefined);
  });

  it.each([
    ["empty question", { question: "   " }],
    ["missing question", {}],
    ["unknown field (limits are server config)", { question: "q", maxSteps: 10 }],
    ["too long", { question: "x".repeat(2_001) }],
    ["think not a boolean", { question: "q", think: "true" }],
  ])("400 for %s, without running the agent or the limiter", async (_name, body) => {
    const response = await api.post(PATH).send(body);

    expect(response.status).toBe(400);
    expect(runAgent).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it.each([
    [{ stopReason: "deadline" }, 504, "DEADLINE_EXCEEDED"],
    [{ stopReason: "model_error", error: { kind: "unavailable", message: "Ollama chat failed: fetch failed", retryable: true } }, 503, "DEPENDENCY_UNAVAILABLE"],
    [{ stopReason: "model_error", error: { kind: "http", message: "Ollama chat failed: HTTP 404", retryable: false } }, 502, "DEPENDENCY_FAILED"],
  ] as const)("maps %j to %i", async (overrides, status, code) => {
    runAgent.mockResolvedValue({ ...answered, answer: null, ...overrides });

    const response = await api.post(PATH).send({ question: "q" });

    expect(response.status).toBe(status);
    expect(response.body.error).toMatchObject({ code });
    expect(JSON.stringify(response.body)).not.toMatch(/Ollama/);
  });

  it("429 over the rate limit (route agent_ask), the agent does not run", async () => {
    const before = await metricValue(rateLimitDecisionsTotal, { route: "agent_ask", outcome: "limited_client" });
    sendCommand.mockResolvedValue([0, 7_000, 0, 10]);

    const response = await api.post(PATH).send({ question: "q" });

    expect(response.status).toBe(429);
    expect(response.headers["retry-after"]).toBe("7");
    expect(runAgent).not.toHaveBeenCalled();
    expect(await metricValue(rateLimitDecisionsTotal, { route: "agent_ask", outcome: "limited_client" })).toBe(before + 1);
  });

  it("503 AGENT_BUSY with Retry-After while AGENT_MAX_CONCURRENT (1) runs are in flight", async () => {
    let finish: (value: RunResult) => void = () => {};
    runAgent.mockImplementationOnce(() => new Promise<RunResult>((resolve) => (finish = resolve)));
    const before = await metricValue(agentBusyRejectionsTotal);

    const first = api.post(PATH).send({ question: "first" }).then((r) => r);
    // Wait until the first request holds the slot.
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(1));

    const second = await api.post(PATH).send({ question: "second" });
    expect(second.status).toBe(503);
    expect(second.body.error).toMatchObject({ code: "AGENT_BUSY" });
    expect(second.headers["retry-after"]).toBe("15");
    expect(await metricValue(agentBusyRejectionsTotal)).toBe(before + 1);

    finish(answered);
    expect((await first).status).toBe(200);

    // The slot is free again.
    const third = await api.post(PATH).send({ question: "third" });
    expect(third.status).toBe(200);
  });

  it("frees the slot when the run throws (500)", async () => {
    runAgent.mockRejectedValueOnce(new RangeError("bug"));

    expect((await api.post(PATH).send({ question: "q" })).status).toBe(500);
    expect((await api.post(PATH).send({ question: "q" })).status).toBe(200);
  });
});

describe("POST /v1/agent/ask/stream (SSE)", () => {
  const STREAM = "/v1/agent/ask/stream";

  /** Splits an SSE body into [event, data] pairs (comments skipped). */
  function frames(body: string): [string, unknown][] {
    return body
      .split("\n\n")
      .filter((block) => block.startsWith("event: "))
      .map((block) => {
        const [eventLine, dataLine] = block.split("\n");
        return [eventLine!.slice("event: ".length), JSON.parse(dataLine!.slice("data: ".length))];
      });
  }

  it("streams the run events, then done with the same data as the JSON endpoint", async () => {
    runAgent.mockImplementationOnce(async (input: { onEvent?: (e: unknown) => void }) => {
      input.onEvent?.({ type: "step", step: 1 });
      input.onEvent?.({ type: "tool", tool: "listMovies" });
      input.onEvent?.({ type: "step", step: 2 });
      input.onEvent?.({ type: "delta", text: "The newest " });
      input.onEvent?.({ type: "delta", text: "movie is Golden Code 42." });
      return answered;
    });

    const res = await api.post(STREAM).send({ question: "Newest movie?" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(res.headers["cache-control"]).toContain("no-cache");
    expect(frames(res.text)).toEqual([
      ["step", { step: 1 }],
      ["tool", { tool: "listMovies" }],
      ["step", { step: 2 }],
      ["delta", { text: "The newest " }],
      ["delta", { text: "movie is Golden Code 42." }],
      [
        "done",
        expect.objectContaining({
          answer: "The newest movie is Golden Code 42.",
          stopReason: "answered",
          toolCalls: [{ tool: "listMovies", outcome: "ok" }],
        }),
      ],
    ]);
  });

  it("a run failure after the stream started is an error event with a fixed message", async () => {
    runAgent.mockResolvedValueOnce({
      ...answered,
      stopReason: "model_error",
      answer: null,
      error: { kind: "unavailable", message: "Ollama chat failed: fetch failed", retryable: true },
    });

    const res = await api.post(STREAM).send({ question: "q" });

    expect(res.status).toBe(200);
    expect(frames(res.text)).toEqual([
      ["error", { code: "DEPENDENCY_UNAVAILABLE", message: "Upstream dependency unavailable" }],
    ]);
    expect(res.text).not.toContain("fetch failed");
  });

  it("an unexpected throw becomes an INTERNAL_ERROR event and frees the slot", async () => {
    runAgent.mockRejectedValueOnce(new Error("bug"));

    const res = await api.post(STREAM).send({ question: "q" });
    expect(frames(res.text)).toEqual([["error", { code: "INTERNAL_ERROR", message: "Internal server error" }]]);

    const next = await api.post(STREAM).send({ question: "q" });
    expect(frames(next.text).at(-1)![0]).toBe("done");
  });

  it("validation and AGENT_BUSY stay JSON errors with their status (nothing streamed)", async () => {
    const invalid = await api.post(STREAM).send({ question: "" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("VALIDATION_ERROR");

    let finish: (value: RunResult) => void = () => {};
    runAgent.mockImplementationOnce(() => new Promise<RunResult>((resolve) => (finish = resolve)));
    const first = api.post(STREAM).send({ question: "first" }).then((r) => r);
    await vi.waitFor(() => expect(runAgent).toHaveBeenCalled());

    // The JSON endpoint and the stream share one gate.
    const busy = await api.post(PATH).send({ question: "second" });
    expect(busy.status).toBe(503);
    expect(busy.body.error.code).toBe("AGENT_BUSY");

    finish(answered);
    expect((await first).status).toBe(200);
  });
});
