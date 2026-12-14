import { Router } from "express";
import { protect } from "../modules/auth/auth.middleware.ts";
import { answerQuestion, searchKnowledgeBase } from "../modules/rag/rag.controller.ts";
import { knowledgeBaseSearchBodySchema } from "../modules/rag/validation/knowledge-base-search.ts";
import { ragAnswerBodySchema } from "../modules/rag/validation/rag-answer.ts";
import { asyncHandler } from "../utils/errors.ts";
import { rateLimit } from "../utils/rate-limit.ts";
import { validate } from "../utils/validate-query.ts";

// Always mounted: without RAG config the handlers answer 503 RAG_NOT_CONFIGURED
// (stable route labels in metrics; clearer than a 404).
export const router = Router();

router.post(
  "/knowledge-base/search",
  validate("body", knowledgeBaseSearchBodySchema),
  asyncHandler(searchKnowledgeBase),
);

router.post(
  "/rag/answer",
  // P12.4: signed-in users only (viewer+); search stays public (free, local embeddings).
  ...protect("viewer"),
  validate("body", ragAnswerBodySchema),
  // Billable (generation): 429 over the limit, 503 when the limiter is unavailable (P7.5).
  asyncHandler(rateLimit("rag_answer")),
  asyncHandler(answerQuestion),
);
