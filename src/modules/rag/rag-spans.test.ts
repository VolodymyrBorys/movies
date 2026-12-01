import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { installTestTracing } from "../../test/otel-test-context.ts";

// P7.1: RAG spans. Replaced: external I/O only (Qdrant client, Gemini client, backoff sleep)
// and the logger (needs PG_*). Embedding (stub), search, context, RagService and the retry
// loop stay real, so the span tree is the one production code builds.
const { generateContent, sleep, qdrant } = vi.hoisted(() => ({
  generateContent: vi.fn(),
  sleep: vi.fn(),
  qdrant: { respond: (): Promise<unknown> => Promise.resolve({ points: [] }) },
}));

vi.mock("../../infrastructure/qdrant/qdrant.client.ts", () => ({
  getQdrantClient: () => ({ query: (): Promise<unknown> => qdrant.respond() }),
}));

vi.mock("../../infrastructure/gemini/gemini.client.ts", () => ({
  getGeminiClient: () => ({ models: { generateContent } }),
}));

vi.mock("node:timers/promises", () => ({ setTimeout: sleep }));

vi.mock("../../infrastructure/logger.ts", async () => {
  const { pino } = await import("pino");
  return { logger: pino({ level: "silent" }) };
});

const tracing = installTestTracing();

const { timeStage } = await import("./rag-metrics.ts");
const { generateWithRetries } = await import("./generation/gemini-generate.ts");
const { RagService } = await import("./rag-service.ts");
const { ClientDisconnectedError } = await import("../../utils/request-signal.ts");

const QUESTION = "How does WAL recovery work? secret-question-marker";
const CHUNK_TEXT = "WAL replay restores pages. secret-chunk-marker";
const PROMPT = "prompt with secret-prompt-marker";

function spanNamed(name: string): ReadableSpan {
  const found = tracing.spans().filter((s) => s.name === name);
  expect(found, `exactly one span "${name}"`).toHaveLength(1);
  return found[0] as ReadableSpan;
}

function parentId(span: ReadableSpan): string | undefined {
  return span.parentSpanContext?.spanId;
}

function apiError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

afterAll(async () => {
  await tracing.teardown();
});

beforeEach(() => {
  tracing.reset();
  generateContent.mockReset();
  sleep.mockReset();
  sleep.mockImplementation(async () => {});
  vi.spyOn(Math, "random").mockReturnValue(0);
});

describe("timeStage span", () => {
  it("names the span after the stage and records ok", async () => {
    await timeStage({ stage: "embed", operation: "retrieval" }, undefined, async () => 1);

    const span = spanNamed("rag embed");
    expect(span.attributes).toMatchObject({
      "rag.stage": "embed",
      "rag.operation": "retrieval",
      "rag.outcome": "ok",
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it("marks a failure ERROR with an exception event", async () => {
    await expect(
      timeStage({ stage: "search", operation: "retrieval" }, undefined, () =>
        Promise.reject(new Error("qdrant down")),
      ),
    ).rejects.toThrow("qdrant down");

    const span = spanNamed("rag search");
    expect(span.attributes["rag.outcome"]).toBe("error");
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.events.map((e) => e.name)).toContain("exception");
  });

  it("records a cancellation as outcome + reason, not as an error", async () => {
    const controller = new AbortController();

    await expect(
      timeStage({ stage: "generate", operation: "answer" }, controller.signal, async () => {
        controller.abort(new ClientDisconnectedError());
        throw new Error("aborted");
      }),
    ).rejects.toThrow("aborted");

    const span = spanNamed("rag generate");
    expect(span.attributes).toMatchObject({
      "rag.outcome": "cancelled",
      "rag.abort_reason": "ClientDisconnectedError",
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    expect(span.events).toHaveLength(0);
  });
});

describe("generation attempt spans", () => {
  const request = {
    operation: "answer" as const,
    prompt: PROMPT,
    systemInstruction: "system",
    temperature: 0.2,
    maxOutputTokens: 100,
  };

  it("one span per attempt under `rag generate`, backoff outside the attempts", async () => {
    generateContent
      .mockRejectedValueOnce(apiError(503))
      .mockResolvedValueOnce({ text: "answer" });

    await expect(generateWithRetries(request)).resolves.toMatchObject({ text: "answer" });

    const stage = spanNamed("rag generate");
    const attempts = tracing
      .spans()
      .filter((s) => s.name === "rag generate attempt")
      .sort((a, b) => Number(a.attributes["rag.attempt"]) - Number(b.attributes["rag.attempt"]));

    expect(attempts).toHaveLength(2);
    const [first, second] = attempts as [ReadableSpan, ReadableSpan];

    for (const attempt of attempts) {
      expect(parentId(attempt)).toBe(stage.spanContext().spanId);
    }
    expect(first.attributes).toMatchObject({
      "rag.attempt": 1,
      "rag.outcome": "retryable_error",
      "rag.upstream.status": 503,
      "rag.retry_delay_ms": 1000,
    });
    expect(first.status.code).toBe(SpanStatusCode.ERROR);
    expect(second.attributes).toMatchObject({ "rag.attempt": 2, "rag.outcome": "ok" });
    expect(second.status.code).toBe(SpanStatusCode.UNSET);

    // The attempt ended before the backoff sleep was entered.
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(stage.attributes["rag.outcome"]).toBe("ok");
  });

  it("a non-retryable failure ends with one ERROR attempt", async () => {
    generateContent.mockRejectedValueOnce(apiError(400));

    await expect(generateWithRetries(request)).rejects.toThrow();

    const attempt = spanNamed("rag generate attempt");
    expect(attempt.attributes).toMatchObject({
      "rag.outcome": "error",
      "rag.upstream.status": 400,
    });
    expect(attempt.attributes["rag.retry_delay_ms"]).toBeUndefined();
    expect(spanNamed("rag generate").status.code).toBe(SpanStatusCode.ERROR);
  });

  it("a cancelled attempt is not an error", async () => {
    const controller = new AbortController();
    generateContent.mockImplementationOnce(async () => {
      controller.abort(new ClientDisconnectedError());
      throw new Error("aborted by SDK");
    });

    await expect(generateWithRetries({ ...request, signal: controller.signal })).rejects.toThrow();

    const attempt = spanNamed("rag generate attempt");
    expect(attempt.attributes).toMatchObject({
      "rag.outcome": "cancelled",
      "rag.abort_reason": "ClientDisconnectedError",
    });
    expect(attempt.status.code).toBe(SpanStatusCode.UNSET);
  });
});

describe("RAG answer span tree (Gemini stub, Qdrant mocked)", () => {
  const service = new RagService();

  it("answer → knowledge-base search → embed + search, counts only", async () => {
    qdrant.respond = () =>
      Promise.resolve({
        points: [
          {
            id: "p1",
            score: 0.9,
            payload: {
              documentId: "doc-1",
              content: CHUNK_TEXT,
              source: "manual.md",
              chunkIndex: 0,
              indexedAt: "2026-11-16T00:00:00.000Z",
            },
          },
        ],
      });

    const result = await service.answer({ question: QUESTION });
    expect(result.metadata.generationSkipped).toBe(false);

    const answer = spanNamed("rag answer");
    const kb = spanNamed("rag knowledge-base search");
    const embed = spanNamed("rag embed");
    const search = spanNamed("rag search");

    expect(parentId(kb)).toBe(answer.spanContext().spanId);
    expect(parentId(embed)).toBe(kb.spanContext().spanId);
    expect(parentId(search)).toBe(kb.spanContext().spanId);

    expect(answer.attributes).toMatchObject({
      "rag.outcome": "ok",
      "rag.generation_skipped": false,
      "rag.model": "stub",
    });
    expect(kb.attributes).toMatchObject({ "rag.retrieved_chunks": 1, "rag.included_chunks": 1 });
    expect(embed.attributes).toMatchObject({
      "rag.embed.task_type": "RETRIEVAL_QUERY",
      "rag.stub": true,
    });
    expect(search.attributes).toMatchObject({ "rag.search.results": 1 });

    // Span data rule: no question, chunk text or answer in any attribute or event.
    const serialized = JSON.stringify(
      tracing.spans().map((s) => ({ name: s.name, attributes: s.attributes, events: s.events })),
    );
    expect(serialized).not.toContain("secret-question-marker");
    expect(serialized).not.toContain("secret-chunk-marker");
    expect(serialized).not.toContain(result.answer);
  });

  it("empty context: generation skipped is on the answer span", async () => {
    qdrant.respond = () => Promise.resolve({ points: [] });

    await service.answer({ question: QUESTION });

    expect(spanNamed("rag answer").attributes).toMatchObject({
      "rag.generation_skipped": true,
      "rag.outcome": "ok",
    });
    expect(spanNamed("rag knowledge-base search").attributes["rag.retrieved_chunks"]).toBe(0);
  });
});
