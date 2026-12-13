import { Router } from "express";
import { protect } from "../modules/auth/auth.middleware.ts";
import { streamReviewEvents } from "../modules/reviews/review-events.controller.ts";
import { getReviewJob } from "../modules/reviews/review-jobs.controller.ts";
import { reviewJobIdParamsSchema } from "../modules/reviews/validation/review-job-id-params.ts";
import { asyncHandler } from "../utils/errors.ts";
import { validate } from "../utils/validate-query.ts";

// The job is created by POST /v1/movies/:id/review (routes/movies.ts).
export const router = Router();

router.get(
  "/review-jobs/:id",
  validate("params", reviewJobIdParamsSchema),
  asyncHandler(getReviewJob),
);

// Live review text as SSE (2026-12-13, src/modules/reviews/review-events.ts). Viewer+: unlike
// the one-shot GET above, a stream holds a connection and polls Redis for up to 150 s. GET is
// a safe method, so protect() skips the Origin check; EventSource sends the session cookie
// same-origin. Own path prefix (not /review-jobs/:id/events) so the edge can route it to a
// long-timeout rule by prefix (Gateway API regex precedence is implementation-specific).
router.get(
  "/review-events/:id",
  ...protect("viewer"),
  validate("params", reviewJobIdParamsSchema),
  asyncHandler(streamReviewEvents),
);
