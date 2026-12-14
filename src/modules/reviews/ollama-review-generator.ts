import { AgentModelError } from "../agent/agent.errors.ts";
import { OllamaChatClient } from "../agent/ollama-chat-client.ts";
import {
  REVIEW_MAX_OUTPUT_TOKENS,
  REVIEW_SYSTEM_INSTRUCTION,
  REVIEW_TEMPERATURE,
  buildReviewPrompt,
  type MovieReviewResult,
} from "../rag/generation/movie-review-generation.service.ts";
import { RagInputError, RagUpstreamError } from "../rag/rag.errors.ts";
import type { ReviewGenerationInput, ReviewGenerator } from "./review-generator.ts";

// Review generation on local Ollama (REVIEW_GENERATOR=ollama, the default since 2026-12-13).
// Same system instruction, prompt (delimiters neutralized), temperature and output bound as
// the Gemini review service: switching the generator changes the model, not the task.
//
// One model call per attempt, no in-process retry: the review handler already retries
// transient failures through the TTL retry queues (max 5 attempts), and a local model gains
// nothing from an immediate second call.
//
// LAB: simplified — prefetch 4 means up to 4 concurrent calls, which Ollama queues on one GPU
// (and shares with the agent). Production would bound model concurrency per GPU explicitly.

/**
 * Same window as the agent (AGENT_NUM_CTX default): Ollama reloads the model runner when
 * num_ctx changes between requests, which would make agent and reviews evict each other.
 * Fits the largest prompt: 5000-char description + instruction + 1024 output tokens.
 */
export const REVIEW_OLLAMA_NUM_CTX = 8_192;

type ChatClient = Pick<OllamaChatClient, "chat" | "model">;

export class OllamaReviewGenerator implements ReviewGenerator {
  private readonly client: ChatClient;

  constructor(client: ChatClient) {
    this.client = client;
  }

  static create(options: {
    url: string;
    model: string;
    timeoutMs: number;
    /** Test seam. */
    fetch?: typeof fetch;
  }): OllamaReviewGenerator {
    return new OllamaReviewGenerator(
      new OllamaChatClient({
        url: options.url,
        model: options.model,
        // A short review needs no reasoning; thinking would multiply latency (P8: ≈22 s/turn).
        think: "off",
        timeoutMs: options.timeoutMs,
        numCtx: REVIEW_OLLAMA_NUM_CTX,
        temperature: REVIEW_TEMPERATURE,
        numPredict: REVIEW_MAX_OUTPUT_TOKENS,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }),
    );
  }

  async generate(input: ReviewGenerationInput): Promise<MovieReviewResult> {
    if (!input.title.trim()) {
      throw new RagInputError("Movie title cannot be empty");
    }

    let content: string;
    try {
      const result = await this.client.chat({
        messages: [
          { role: "system", content: REVIEW_SYSTEM_INSTRUCTION },
          { role: "user", content: buildReviewPrompt(input) },
        ],
        ...(input.signal ? { signal: input.signal } : {}),
        // Live text: Ollama streams NDJSON; the result is still the assembled whole.
        ...(input.onDelta ? { onContentDelta: input.onDelta } : {}),
      });
      content = result.content.trim();
    } catch (error: unknown) {
      // Caller's deadline / shutdown: rethrow as is, the handler decides by the signal.
      if (input.signal?.aborted) throw error;
      if (error instanceof AgentModelError) {
        // The handler treats a non-retryable RagUpstreamError as permanent (no more attempts):
        // e.g. 404 = model not pulled. Timeouts, 5xx and connection refused stay retryable.
        throw new RagUpstreamError("generate", `Ollama review failed: ${error.message}`, {
          retryable: error.retryable,
          cause: error,
        });
      }
      throw error;
    }

    if (content === "") {
      // Sampling can produce an empty answer; another attempt may not.
      throw new RagUpstreamError("generate", "Ollama returned an empty review", { retryable: true });
    }

    return { review: content, model: this.client.model };
  }
}
