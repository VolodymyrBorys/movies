import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

// HTTP-level test: real app, router, Zod validation, controller, request signal and error
// mapping. Replaced: KnowledgeBaseSearchService (its pipeline has its own unit tests),
// PG/Redis/logger (not used by this route), and the deadline (100 ms instead of 5 s).
// Gemini/Qdrant are never reached, so no network and no cost.

vi.mock("../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

vi.mock("../infrastructure/postgres.ts", () => ({
  PG: { readQuery: vi.fn(), writeQuery: vi.fn(), transaction: vi.fn() },
}));

// Rate limiter (P7.5): real middleware + RateLimiter, fake Redis reply of the Lua script
// ({allowed, retryAfterMs, client tokens, global tokens}); the script runs in
// rate-limiter.int.test.ts.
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

vi.mock("../modules/rag/rag-deadlines.ts", () => ({
  SEARCH_DEADLINE_MS: 100,
  ANSWER_DEADLINE_MS: 100,
  REVIEW_DEADLINE_MS: 100,
}));

const { search, answer } = vi.hoisted(() => ({ search: vi.fn(), answer: vi.fn() }));

vi.mock("../modules/rag/knowledge-base-search.service.ts", () => ({
  knowledgeBaseSearchService: { search },
}));

vi.mock("../modules/rag/rag-service.ts", () => ({
  ragService: { answer },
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
const { RagNotConfiguredError } = await import("../config/rag.ts");
const { RagUpstreamError } = await import("../modules/rag/rag.errors.ts");
const { ClientDisconnectedError } = await import("../utils/request-signal.ts");
const { abortInFlightRequests } = await import("../infrastructure/shutdown-signal.ts");

const PATH = "/v1/knowledge-base/search";

type SearchOptions = {
  retrieval?: { limit?: number };
  context?: { maxChunks?: number };
  signal: AbortSignal;
};

const source = {
  id: "p1",
  documentId: "doc-1",
  source: "manual.md",
  chunkIndex: 0,
  score: 0.9,
};

const chunk = { ...source, content: "WAL replay restores committed changes." };

const searchResult = {
  context: {
    text: "[Source: manual.md]\n\nWAL replay restores committed changes.",
    sources: [source],
    chunks: [chunk],
    includedChunks: 1,
  },
  retrievedChunks: 3,
};

/** Never settles on its own; rejects like the SDK does (bare AbortError) once the signal aborts. */
function pendingUntilAborted(_input: unknown, options: SearchOptions): Promise<never> {
  const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
  return new Promise((_, reject) => {
    // An already-aborted signal never fires 'abort' again (the real services check it first).
    if (options.signal.aborted) {
      reject(abortError());
      return;
    }
    options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

function lastOptions(): SearchOptions {
  const [, options] = search.mock.lastCall as [unknown, SearchOptions];
  return options;
}

const answerResult = {
  answer: "PostgreSQL replays WAL from the last checkpoint.",
  model: "gemini-3.8-flash",
  sources: [source],
  metadata: {
    retrievedChunks: 3,
    includedChunks: 1,
    contextLength: 57,
    generationSkipped: false,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  sendCommand.mockResolvedValue([1, 0, 9, 59]);
  search.mockResolvedValue(searchResult);
  answer.mockResolvedValue(answerResult);
});

describe("POST /v1/knowledge-base/search", () => {
  it("returns chunks with content and retrieval metadata", async () => {
    const res = await api.post(PATH).send({ query: "  how does recovery work?  " });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: { chunks: [chunk], retrievedChunks: 3, includedChunks: 1 },
    });
    // Prompt-formatted text is an internal detail of generation, not part of this API.
    expect(res.body.data).not.toHaveProperty("text");
    expect(res.headers["x-request-id"]).toEqual(expect.any(String));
  });

  it("passes the trimmed query and a request signal, leaving defaults to the services", async () => {
    await api.post(PATH).send({ query: "  recovery  " });

    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.lastCall?.[0]).toEqual({ query: "recovery" });
    const options = lastOptions();
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options).not.toHaveProperty("retrieval");
    expect(options).not.toHaveProperty("context");
  });

  it("applies limit to both retrieval and returned chunks", async () => {
    await api.post(PATH).send({ query: "recovery", limit: 7 });

    expect(lastOptions()).toMatchObject({
      retrieval: { limit: 7 },
      context: { maxChunks: 7 },
    });
  });

  it("does not abort the signal after a successful response", async () => {
    await api.post(PATH).send({ query: "recovery" });
    const { signal } = lastOptions();

    await new Promise((resolve) => setTimeout(resolve, 150)); // past the 100 ms deadline

    expect(signal.aborted).toBe(false);
  });

  describe("validation", () => {
    it.each([
      ["missing query", {}],
      ["empty query", { query: "" }],
      ["whitespace-only query", { query: "   " }],
      ["query over 1000 chars", { query: "x".repeat(1_001) }],
      ["non-string query", { query: 42 }],
      ["limit 0", { query: "q", limit: 0 }],
      ["limit 21", { query: "q", limit: 21 }],
      ["fractional limit", { query: "q", limit: 1.5 }],
      ["string limit", { query: "q", limit: "5" }],
      ["unknown field", { query: "q", minScore: 0.5 }],
    ])("rejects %s with 400 before any upstream call", async (_name, body) => {
      const res = await api.post(PATH).send(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
      expect(search).not.toHaveBeenCalled();
    });

    it("accepts a 1000-char query and limit 20", async () => {
      const res = await api
        .post(PATH)
        .send({ query: "x".repeat(1_000), limit: 20 });

      expect(res.status).toBe(200);
    });
  });

  describe("errors", () => {
    it("answers 503 RAG_NOT_CONFIGURED without leaking env variable names", async () => {
      search.mockRejectedValue(new RagNotConfiguredError());

      const res = await api.post(PATH).send({ query: "q" });

      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        error: { code: "RAG_NOT_CONFIGURED", message: "RAG is not configured" },
      });
    });

    it.each([
      [true, 503, "DEPENDENCY_UNAVAILABLE"],
      [false, 502, "DEPENDENCY_FAILED"],
    ])("maps an upstream failure (retryable=%s) to %i without upstream text", async (retryable, status, code) => {
      search.mockRejectedValue(
        new RagUpstreamError("search", "search failed: Unexpected Response: 503 <raw body>", {
          retryable,
        }),
      );

      const res = await api.post(PATH).send({ query: "q" });

      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
      expect(JSON.stringify(res.body)).not.toContain("raw body");
    });

    it("answers 504 when the deadline passes, even though the SDK threw a bare AbortError", async () => {
      search.mockImplementation(pendingUntilAborted);

      const startedAt = Date.now();
      const res = await api.post(PATH).send({ query: "q" });

      expect(res.status).toBe(504);
      expect(res.body.error.code).toBe("DEADLINE_EXCEEDED");
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90);
    });

    it("aborts the pipeline when the client disconnects", async () => {
      search.mockImplementation(pendingUntilAborted);

      await expect(
        api.post(PATH).send({ query: "q" }).timeout(30),
      ).rejects.toThrow();

      // The server sees 'close' before the 100 ms deadline: the reason is the disconnect.
      await vi.waitFor(() => {
        expect(lastOptions().signal.reason).toBeInstanceOf(ClientDisconnectedError);
      });
    });

    it("answers 500 INTERNAL_ERROR for an unexpected error", async () => {
      search.mockRejectedValue(new Error("boom"));

      const res = await api.post(PATH).send({ query: "q" });

      expect(res.status).toBe(500);
      expect(res.body.error).toEqual({
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      });
    });
  });
});

describe("POST /v1/rag/answer", () => {
  const ANSWER = "/v1/rag/answer";

  function lastAnswerOptions(): { signal: AbortSignal } {
    const [, options] = answer.mock.lastCall as [unknown, { signal: AbortSignal }];
    return options;
  }

  it("returns the answer, model, sources and metadata", async () => {
    const res = await api.post(ANSWER).send({ question: "How does recovery work?" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: answerResult });
  });

  it("passes the trimmed question and only a request signal (no client-controlled retrieval)", async () => {
    await api.post(ANSWER).send({ question: "  recovery?  " });

    expect(answer.mock.lastCall?.[0]).toEqual({ question: "recovery?" });
    const options = lastAnswerOptions();
    expect(Object.keys(options)).toEqual(["signal"]);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns 200 with the fallback when generation was skipped (empty context)", async () => {
    const skipped = {
      answer: "I don't have enough relevant information in the provided documents to answer this question.",
      model: null,
      sources: [],
      metadata: { retrievedChunks: 0, includedChunks: 0, contextLength: 0, generationSkipped: true },
    };
    answer.mockResolvedValue(skipped);

    const res = await api.post(ANSWER).send({ question: "unknown topic" });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(skipped);
  });

  it.each([
    ["missing question", {}],
    ["whitespace-only question", { question: "  " }],
    ["question over 1000 chars", { question: "x".repeat(1_001) }],
    ["retrieval options", { question: "q", retrieval: { limit: 50 } }],
  ])("rejects %s with 400 before any upstream call", async (_name, body) => {
    const res = await api.post(ANSWER).send(body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(answer).not.toHaveBeenCalled();
  });

  it("answers 503 when Gemini stays unavailable after retries", async () => {
    answer.mockRejectedValue(
      new RagUpstreamError("generate", "generate failed: HTTP 503", { retryable: true }),
    );

    const res = await api.post(ANSWER).send({ question: "q" });

    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({
      code: "DEPENDENCY_UNAVAILABLE",
      message: "Upstream dependency unavailable",
    });
  });

  it("answers 504 when the deadline passes during generation", async () => {
    answer.mockImplementation(pendingUntilAborted);

    const res = await api.post(ANSWER).send({ question: "q" });

    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe("DEADLINE_EXCEEDED");
  });

  it("answers 503 RAG_NOT_CONFIGURED without config", async () => {
    answer.mockRejectedValue(new RagNotConfiguredError());

    const res = await api.post(ANSWER).send({ question: "q" });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("RAG_NOT_CONFIGURED");
  });
  describe("rate limit (P7.5)", () => {
    it("sends the client's limit headers on an allowed request", async () => {
      const res = await api.post(ANSWER).send({ question: "q" });

      expect(res.status).toBe(200);
      expect(res.headers["ratelimit-limit"]).toBe("10");
      expect(res.headers["ratelimit-remaining"]).toBe("9");
      expect(sendCommand.mock.calls[0]?.[0]?.[0]).toBe("EVALSHA");
    });

    it("answers 429 RATE_LIMITED with Retry-After without calling the pipeline", async () => {
      sendCommand.mockResolvedValue([0, 2_500, 0, 40]);

      const res = await api.post(ANSWER).send({ question: "q" });

      expect(res.status).toBe(429);
      expect(res.headers["retry-after"]).toBe("3");
      expect(res.body.error).toEqual({ code: "RATE_LIMITED", message: "Too many requests" });
      expect(answer).not.toHaveBeenCalled();
    });

    it("fails closed: 503 RATE_LIMIT_UNAVAILABLE when Redis fails", async () => {
      sendCommand.mockRejectedValue(new Error("The client is closed"));

      const res = await api.post(ANSWER).send({ question: "q" });

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("RATE_LIMIT_UNAVAILABLE");
      expect(answer).not.toHaveBeenCalled();
    });

    it("spends no token on an invalid request (validation runs first)", async () => {
      const res = await api.post(ANSWER).send({});

      expect(res.status).toBe(400);
      expect(sendCommand).not.toHaveBeenCalled();
    });

    it("does not limit the search endpoint (not billable)", async () => {
      await api.post(PATH).send({ query: "q" });

      expect(sendCommand).not.toHaveBeenCalled();
    });
  });
});

// Must stay last: the shutdown signal is process-wide and one-shot.
describe("POST /v1/knowledge-base/search during shutdown", () => {
  it("aborts in-flight requests with 503 and rejects new ones immediately", async () => {
    search.mockImplementation(pendingUntilAborted);

    const inFlight = api.post(PATH).send({ query: "q" }).then((r) => r);
    await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    abortInFlightRequests();

    const res = await inFlight;
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("SERVICE_SHUTTING_DOWN");

    const late = await api.post(PATH).send({ query: "q" });
    expect(late.status).toBe(503);
    expect(late.body.error.code).toBe("SERVICE_SHUTTING_DOWN");
    // The late request never started the (billable) pipeline.
    expect(search).toHaveBeenCalledTimes(1);
  });
});
