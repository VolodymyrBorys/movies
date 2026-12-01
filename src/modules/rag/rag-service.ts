import { ragGenerationSkippedTotal } from "../../infrastructure/metrics.ts";
import { geminiGenerationService } from "./generation/gemini-generation.service.ts";
import { knowledgeBaseSearchService } from "./knowledge-base-search.service.ts";
import { RagInputError } from "./rag.errors.ts";
import { withRagSpan } from "./rag-spans.ts";
import type {
  RagAnswerInput,
  RagAnswerOptions,
  RagAnswerResult,
} from "./rag.types.ts";

const DEFAULT_INSUFFICIENT_CONTEXT_ANSWER =
  "I don't have enough relevant information in the provided documents to answer this question.";

export class RagService {
  async answer(
    input: RagAnswerInput,
    options: RagAnswerOptions = {},
  ): Promise<RagAnswerResult> {
    const question = input.question.trim();

    if (!question) {
      throw new RagInputError("Question cannot be empty");
    }

    // Span (P7.1): skip flag and model only, never the question or the answer.
    return withRagSpan("rag answer", {}, options.signal, async (span) => {
      // 1. Retrieve knowledge and build context.
      const searchResult = await knowledgeBaseSearchService.search(
        { query: question },
        options,
      );

      const { context, retrievedChunks } = searchResult;

      // 2. Handle empty context without calling Gemini.
      if (!context.text) {
        ragGenerationSkippedTotal.inc();
        span.setAttribute("rag.generation_skipped", true);
        return {
          answer: DEFAULT_INSUFFICIENT_CONTEXT_ANSWER,
          model: null,
          sources: [],
          metadata: {
            retrievedChunks,
            includedChunks: 0,
            contextLength: 0,
            generationSkipped: true,
          },
        };
      }

      // 3. Generate answer using retrieved context.
      const generation = await geminiGenerationService.generate({
        question,
        context: context.text,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      span.setAttributes({
        "rag.generation_skipped": false,
        "rag.model": generation.model,
      });

      // 4. Return answer, sources and metadata.
      return {
        answer: generation.answer,
        model: generation.model,
        sources: context.sources,
        metadata: {
          retrievedChunks,
          includedChunks: context.includedChunks,
          contextLength: context.text.length,
          generationSkipped: false,
        },
      };
    });
  }
}

export const ragService = new RagService();
