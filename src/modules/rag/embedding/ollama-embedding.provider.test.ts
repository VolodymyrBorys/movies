import { describe, expect, it } from "vitest";
import { OllamaEmbeddingProvider } from "./ollama-embedding.provider.ts";
import { EmbeddingService } from "./embedding.service.ts";
import { RagUpstreamError } from "../rag.errors.ts";

// Only the HTTP transport is replaced (injected `fetch`); request building, timeout,
// cancellation and error mapping stay real. The fake is a plain function, not vi.fn():
// Vitest spies attach handlers to returned promises and would hide unhandled rejections.

const DIMENSIONS = 768;
const vector = Array.from({ length: DIMENSIONS }, (_, i) => i / DIMENSIONS);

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

function provider(respond: (call: Call) => Promise<Response>, timeoutMs?: number) {
  const fetch = fakeFetch(respond);
  return {
    calls: fetch.calls,
    provider: new OllamaEmbeddingProvider({
      url: "http://ollama.test:11434/",
      fetch: fetch.impl,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  };
}

describe("OllamaEmbeddingProvider", () => {
  it("posts the query with the search_query prefix and no truncation", async () => {
    const { provider: p, calls } = provider(async () => json(200, { embeddings: [vector] }));

    await expect(p.embed("what is WAL?", "RETRIEVAL_QUERY")).resolves.toEqual(vector);

    expect(calls).toHaveLength(1);
    const [call] = calls as [Call];
    expect(call.url).toBe("http://ollama.test:11434/api/embed");
    expect(call.init.method).toBe("POST");
    expect(call.body).toEqual({
      model: "nomic-embed-text",
      input: "search_query: what is WAL?",
      truncate: false,
    });
  });

  it("uses the search_document prefix for documents", async () => {
    const { provider: p, calls } = provider(async () => json(200, { embeddings: [vector] }));

    await p.embed("WAL replay restores pages.", "RETRIEVAL_DOCUMENT");

    expect(calls[0]?.body["input"]).toBe("search_document: WAL replay restores pages.");
  });

  it("has its own profile: model, dimensions, collection and minScore", () => {
    const { provider: p } = provider(async () => json(200, {}));

    expect(p.stub).toBe(false);
    expect(p.profile).toEqual({
      provider: "ollama",
      model: "nomic-embed-text",
      dimensions: 768,
      collection: "technical_documents_nomic",
      minScore: 0.65,
    });
  });

  it.each([
    ["HTTP 404 (model not pulled)", 404, { error: 'model "nomic-embed-text" not found' }, false],
    ["HTTP 400 (input too long)", 400, { error: "input length exceeds the context length" }, false],
    ["HTTP 503", 503, {}, true],
    ["HTTP 500", 500, { error: "llama runner process has terminated" }, true],
  ])("maps %s to an embed failure", async (_name, status, body, retryable) => {
    const { provider: p } = provider(async () => json(status, body));

    const error = await p.embed("q", "RETRIEVAL_QUERY").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RagUpstreamError);
    expect(error).toMatchObject({ stage: "embed", retryable });
    expect((error as Error).message).toContain(`HTTP ${status}`);
    const detail = (body as { error?: string }).error;
    if (detail) expect((error as Error).message).toContain(detail);
  });

  it("bounds the upstream error text", async () => {
    const { provider: p } = provider(async () => json(500, { error: "x".repeat(5_000) }));

    const error = (await p.embed("q", "RETRIEVAL_QUERY").catch((e: unknown) => e)) as Error;

    expect(error.message.length).toBeLessThan(300);
  });

  it("maps a connection failure (Ollama not running) to a retryable embed failure", async () => {
    const cause = new TypeError("fetch failed");
    const { provider: p } = provider(() => Promise.reject(cause));

    await expect(p.embed("q", "RETRIEVAL_QUERY")).rejects.toMatchObject({
      name: "RagUpstreamError",
      stage: "embed",
      retryable: true,
      cause,
    });
  });

  it.each([
    ["no embeddings", { model: "nomic-embed-text" }],
    ["empty embeddings", { embeddings: [] }],
    ["wrong dimensionality", { embeddings: [[0.1, 0.2]] }],
    ["non-numeric values", { embeddings: [vector.map(() => "0.1")] }],
  ])("rejects a response with %s as non-retryable", async (_name, body) => {
    const { provider: p } = provider(async () => json(200, body));

    await expect(p.embed("q", "RETRIEVAL_QUERY")).rejects.toMatchObject({
      message: "Invalid embedding response",
      retryable: false,
    });
  });

  it("rejects a non-JSON body as non-retryable", async () => {
    const { provider: p } = provider(async () => new Response("<html>proxy</html>", { status: 200 }));

    await expect(p.embed("q", "RETRIEVAL_QUERY")).rejects.toMatchObject({
      message: "Invalid embedding response",
      retryable: false,
    });
  });

  it("times out on its own and reports a retryable failure", async () => {
    const { provider: p } = provider(pendingUntilAborted, 20);

    await expect(p.embed("q", "RETRIEVAL_QUERY")).rejects.toMatchObject({
      name: "RagUpstreamError",
      message: "Ollama embed timed out after 20ms",
      retryable: true,
    });
  });

  it("rethrows the transport error unchanged when the caller cancels", async () => {
    const controller = new AbortController();
    const reason = new Error("client went away");
    const { provider: p } = provider((call) => {
      const pending = pendingUntilAborted(call);
      controller.abort(reason);
      return pending;
    });

    await expect(p.embed("q", "RETRIEVAL_QUERY", controller.signal)).rejects.toBe(reason);
  });

  it("does not call Ollama for an already aborted caller", async () => {
    const controller = new AbortController();
    controller.abort(new Error("deadline"));
    const { provider: p, calls } = provider(async () => json(200, { embeddings: [vector] }));

    await expect(p.embed("q", "RETRIEVAL_QUERY", controller.signal)).rejects.toThrow("deadline");
    expect(calls).toHaveLength(0);
  });
});

describe("EmbeddingService with the Ollama provider", () => {
  it("embeds documents (no stub) and exposes the Ollama profile", async () => {
    const { provider: p, calls } = provider(async () => json(200, { embeddings: [vector] }));
    const service = new EmbeddingService({ provider: p });

    await expect(service.embedDocument("doc")).resolves.toEqual(vector);
    expect(calls).toHaveLength(1);
    expect(service.profile.collection).toBe("technical_documents_nomic");
  });

  it("validates input before calling Ollama", async () => {
    const { provider: p, calls } = provider(async () => json(200, { embeddings: [vector] }));

    await expect(new EmbeddingService({ provider: p }).embedQuery("  ")).rejects.toThrow(
      "Text cannot be empty",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("EmbeddingService default provider", () => {
  it("is Gemini (stubbed) without config: collection technical_documents", () => {
    const service = new EmbeddingService();

    expect(service.profile).toMatchObject({ provider: "gemini", collection: "technical_documents" });
  });
});
