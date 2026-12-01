import type { EmbeddingProviderName } from "../../../config/rag.ts";
import { RagUpstreamError } from "../rag.errors.ts";

// Embedding providers (P7.2). One profile per provider = one embedding model = one Qdrant
// collection. Vectors of two models live in different spaces (and cosine scales), so they
// must never share a collection; a `minScore` tuned on one model does not carry over.
// Search, upsert and collection setup take the collection from `embeddingService.profile`,
// i.e. from the provider that computed the vectors — never from a separate constant.

export type EmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export interface EmbeddingProfile {
  readonly provider: EmbeddingProviderName;
  readonly model: string;
  readonly dimensions: number;
  /** Qdrant collection holding this model's vectors. */
  readonly collection: string;
}

// The only place for model names, dimensions and collection names (was duplicated in
// 3–4 files before P7.2). Changing a model or dimension = new profile + new collection.
export const EMBEDDING_PROFILES: Readonly<Record<EmbeddingProviderName, EmbeddingProfile>> =
  Object.freeze({
    gemini: Object.freeze({
      provider: "gemini",
      model: "gemini-embedding-001",
      dimensions: 768,
      collection: "technical_documents",
    }),
    ollama: Object.freeze({
      provider: "ollama",
      model: "nomic-embed-text",
      dimensions: 768,
      collection: "technical_documents_nomic",
    }),
  });

export interface EmbeddingProvider {
  readonly profile: EmbeddingProfile;
  /** true: returns stub vectors without calling the model (Gemini stub). */
  readonly stub: boolean;
  /**
   * Returns a validated vector of `profile.dimensions` finite numbers.
   * Errors: RagUpstreamError (stage "embed"), RagNotConfiguredError, or — when the
   * caller's signal aborted — whatever the transport threw (the caller decides).
   */
  embed(text: string, taskType: EmbeddingTaskType, signal?: AbortSignal): Promise<number[]>;
}

/** Shared response check: same messages for every provider. */
export function validateEmbedding(vector: unknown, dimensions: number): number[] {
  if (
    !Array.isArray(vector) ||
    vector.length !== dimensions ||
    !vector.every((value) => typeof value === "number")
  ) {
    throw new RagUpstreamError("embed", "Invalid embedding response", {
      retryable: false,
    });
  }

  if (!vector.every(Number.isFinite)) {
    throw new RagUpstreamError("embed", "Embedding contains invalid values", {
      retryable: false,
    });
  }

  return vector as number[];
}
