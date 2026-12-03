import { contextBuilderService } from "./context/context-builder.service.ts";
import { embeddingService } from "./embedding/embedding.service.ts";
import type {
  KnowledgeBaseSearchInput,
  KnowledgeBaseSearchOptions,
  KnowledgeBaseSearchResult,
} from "./knowledge-base-search.types.ts";
import { RagInputError } from "./rag.errors.ts";
import { withRagSpan } from "./rag-spans.ts";
import { qdrantSearchService } from "./vector-store/qdrant-search.service.ts";

export class KnowledgeBaseSearchService {
  async search(
    input: KnowledgeBaseSearchInput,
    options: KnowledgeBaseSearchOptions = {},
  ): Promise<KnowledgeBaseSearchResult> {
    const query = input.query.trim();

    if (!query) {
      throw new RagInputError("Search query cannot be empty");
    }

    // Span (P7.1): counts only, never the query or chunk content.
    return withRagSpan("rag knowledge-base search", {}, options.signal, async (span) => {
      // 1. Retrieve relevant chunks from Qdrant (defaults + validation inside).
      const searchResults = await qdrantSearchService.search(
        query,
        options.retrieval,
        options.signal,
      );

      // 2. Build context from retrieved chunks (other defaults + validation inside). The
      //    minScore default belongs to the model that computed the vectors (cosine scales
      //    differ per model), so it comes from the active embedding profile.
      const context = contextBuilderService.build(searchResults, {
        minScore: embeddingService.profile.minScore,
        ...options.context,
      });

      span.setAttributes({
        "rag.retrieved_chunks": searchResults.length,
        "rag.included_chunks": context.includedChunks,
        "rag.context_length": context.text.length,
      });

      // 3. Return prepared context and retrieval metadata.
      return {
        context,
        retrievedChunks: searchResults.length,
      };
    });
  }
}

export const knowledgeBaseSearchService = new KnowledgeBaseSearchService();
