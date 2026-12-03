import type { EmbedContentResponse } from "@google/genai";
import { getGeminiClient } from "../../../infrastructure/gemini/gemini.client.ts";
import { RagUpstreamError, toUpstreamError } from "../rag.errors.ts";
import { geminiStubEmbedding, type GeminiStubOptions } from "../gemini-stub.ts";
import {
  EMBEDDING_PROFILES,
  validateEmbedding,
  type EmbeddingProvider,
  type EmbeddingTaskType,
} from "./embedding-provider.ts";

/** Gemini embedContent. LAB: stub on by default (gemini-stub.ts). */
export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly profile = EMBEDDING_PROFILES.gemini;
  readonly stub: boolean;

  constructor(options: GeminiStubOptions = {}) {
    this.stub = options.geminiStub ?? true;
  }

  async embed(
    text: string,
    taskType: EmbeddingTaskType,
    signal?: AbortSignal,
  ): Promise<number[]> {
    if (this.stub) {
      // Document vectors are upserted into Qdrant: a stub vector there would silently
      // corrupt the collection for later real runs, so ingestion refuses instead.
      // Typed as permanent: the ingestion consumer (P7.4) must not retry a refusal that will
      // repeat on every attempt.
      if (taskType === "RETRIEVAL_DOCUMENT") {
        throw new RagUpstreamError(
          "embed",
          "Gemini stub is on: refusing to embed documents (stub vectors would be written to Qdrant)",
          { retryable: false },
        );
      }
      signal?.throwIfAborted();
      return geminiStubEmbedding(this.profile.dimensions);
    }

    // Real implementation below: Gemini embedContent.
    // Client-side cancellation only: Gemini may still bill a request already sent.
    let response: EmbedContentResponse;
    try {
      response = await getGeminiClient().models.embedContent({
        model: this.profile.model,
        contents: text,
        config: {
          taskType,
          outputDimensionality: this.profile.dimensions,
          ...(signal ? { abortSignal: signal } : {}),
        },
      });
    } catch (error: unknown) {
      throw toUpstreamError("embed", error, signal);
    }

    return validateEmbedding(response.embeddings?.[0]?.values, this.profile.dimensions);
  }
}
