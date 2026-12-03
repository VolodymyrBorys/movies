import { ragConfig } from "../../../config/rag.ts";
import { RagInputError } from "../rag.errors.ts";
import { timeStage } from "../rag-metrics.ts";
import type { GeminiStubOptions } from "../gemini-stub.ts";
import type {
  EmbeddingProfile,
  EmbeddingProvider,
  EmbeddingTaskType,
} from "./embedding-provider.ts";
import { GeminiEmbeddingProvider } from "./gemini-embedding.provider.ts";
import { OllamaEmbeddingProvider } from "./ollama-embedding.provider.ts";

export interface EmbeddingServiceOptions extends GeminiStubOptions {
  /** Explicit provider (tests, eval scripts); default: EMBEDDING_PROVIDER from config. */
  provider?: EmbeddingProvider;
}

/**
 * Provider selected by EMBEDDING_PROVIDER (P7.2; default ollama). Gemini keeps its stub
 * (on by default, `geminiStub` applies to it only); Ollama is local and free, never stubbed.
 * Without any RAG config, RAG is off (search fails with RagNotConfiguredError at Qdrant):
 * the Gemini stub is used then, so importing RAG modules never makes a network call.
 */
function createConfiguredProvider(options: GeminiStubOptions): EmbeddingProvider {
  if (!ragConfig || ragConfig.embedding.provider === "gemini") {
    return new GeminiEmbeddingProvider(options);
  }
  return new OllamaEmbeddingProvider({ url: ragConfig.ollama.url });
}

export class EmbeddingService {
  private readonly provider: EmbeddingProvider;

  constructor(options: EmbeddingServiceOptions = {}) {
    this.provider = options.provider ?? createConfiguredProvider(options);
  }

  /** Model, dimensions and the Qdrant collection that holds this model's vectors. */
  get profile(): EmbeddingProfile {
    return this.provider.profile;
  }

  async embedDocument(text: string, signal?: AbortSignal): Promise<number[]> {
    return this.embed(text, "RETRIEVAL_DOCUMENT", signal);
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<number[]> {
    return this.embed(text, "RETRIEVAL_QUERY", signal);
  }

  private async embed(
    text: string,
    taskType: EmbeddingTaskType,
    signal?: AbortSignal,
  ): Promise<number[]> {
    if (!text.trim()) {
      throw new RagInputError("Text cannot be empty");
    }

    // Document embeds belong to ingestion (P7.4): a separate series keeps the query-time
    // embed latency (operation "retrieval") clean.
    const operation = taskType === "RETRIEVAL_DOCUMENT" ? "ingest" : "retrieval";
    return timeStage({ stage: "embed", operation }, signal, (span) => {
      span.setAttributes({
        "rag.embed.task_type": taskType,
        "rag.embed.provider": this.provider.profile.provider,
        "rag.embed.model": this.provider.profile.model,
        "rag.stub": this.provider.stub,
      });
      return this.provider.embed(text, taskType, signal);
    });
  }
}

export const embeddingService = new EmbeddingService();
