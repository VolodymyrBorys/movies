import {
  isTransientUpstreamError,
  RagUpstreamError,
  toUpstreamError,
} from "../rag.errors.ts";
import {
  EMBEDDING_PROFILES,
  validateEmbedding,
  type EmbeddingProvider,
  type EmbeddingTaskType,
} from "./embedding-provider.ts";

// Local embeddings through Ollama's HTTP API (P7.2): POST {url}/api/embed
// { model, input, truncate } → { embeddings: number[][] }. Free and local, so no stub.
// Plain fetch on purpose (no SDK): timeouts, cancellation and error mapping stay visible.

/**
 * nomic-embed-text is trained with task prefixes; they play the role of Gemini's
 * `taskType`. Without them query and document vectors drift apart.
 */
const TASK_PREFIX: Readonly<Record<EmbeddingTaskType, string>> = {
  RETRIEVAL_QUERY: "search_query: ",
  RETRIEVAL_DOCUMENT: "search_document: ",
};

/**
 * Per-request timeout, combined with the caller's signal. Covers a cold model load
 * (first request after `OLLAMA_KEEP_ALIVE`, default 5 min). The API path is additionally
 * bounded by its request deadline (search 5 s). LAB: hypothesis, not measured.
 */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Upstream error text kept in our error message (never the input). */
const MAX_ERROR_DETAIL = 200;

export interface OllamaEmbeddingProviderOptions {
  url: string;
  timeoutMs?: number;
  /** Injection point for tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly profile = EMBEDDING_PROFILES.ollama;
  readonly stub = false;

  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaEmbeddingProviderOptions) {
    this.endpoint = `${options.url.replace(/\/+$/, "")}/api/embed`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async embed(
    text: string,
    taskType: EmbeddingTaskType,
    signal?: AbortSignal,
  ): Promise<number[]> {
    signal?.throwIfAborted();

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.profile.model,
          input: TASK_PREFIX[taskType] + text,
          // Fail instead of silently embedding a truncated text (Ollama default: truncate).
          truncate: false,
        }),
        signal: requestSignal,
      });

      if (!response.ok) {
        throw new RagUpstreamError(
          "embed",
          `Ollama embed failed: HTTP ${response.status}${await errorDetail(response)}`,
          // 404 = model not pulled, 400 = input too long: retrying won't help.
          { retryable: isTransientUpstreamError({ status: response.status }) },
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (error: unknown) {
        if (requestSignal.aborted) throw error;
        throw new RagUpstreamError("embed", "Invalid embedding response", {
          retryable: false,
          cause: error,
        });
      }

      const embeddings = (body as { embeddings?: unknown } | null)?.embeddings;
      const vector = Array.isArray(embeddings) ? (embeddings[0] as unknown) : undefined;
      return validateEmbedding(vector, this.profile.dimensions);
    } catch (error: unknown) {
      // Caller cancelled: rethrow as is, the caller decides by `signal.reason`.
      if (signal?.aborted) throw error;

      if (timeout.aborted) {
        throw new RagUpstreamError(
          "embed",
          `Ollama embed timed out after ${this.timeoutMs}ms`,
          { retryable: true, cause: error },
        );
      }

      // TypeError("fetch failed") = Ollama not running → retryable (rag.errors.ts).
      throw toUpstreamError("embed", error);
    }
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
