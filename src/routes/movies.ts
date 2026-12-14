import { Router, type Request, type Response } from "express";
import { REDIS } from "../infrastructure/redis.ts";
import { MOVIES } from "../models/movies.ts";
import { PG } from "../infrastructure/postgres.ts";
import { asyncHandler } from "../utils/errors.ts";
import { validate } from "../utils/validate-query.ts";
import { getMoviesQuerySchema } from "../modules/movies/validation/get-movies.ts";
import {
  createMovie,
  deleteMovie,
  getMovieById,
  getMoviePlayback,
  getMovies,
  updateMovie,
} from "../modules/movies/movies.controller.ts";
import { requestMovieReview } from "../modules/reviews/review-jobs.controller.ts";
import { rateLimit } from "../utils/rate-limit.ts";
import { protect } from "../modules/auth/auth.middleware.ts";
import { createMovieBodySchema } from "../modules/movies/validation/create-movie.ts";
import { movieIdParamsSchema } from "../modules/movies/validation/movie-id-params.ts";
import { updateMovieBodySchema } from "../modules/movies/validation/update-movie.ts";
import {
  deleteProgress,
  getProgress,
  putProgress,
} from "../modules/media/progress.controller.ts";
import { progressBodySchema } from "../modules/media/progress-validation.ts";

export const router = Router();

router.get(
  "/movies",
  validate("query", getMoviesQuerySchema),
  asyncHandler(getMovies),
);

// P12.4: reads public; writes admin only; review POST viewer+ (billable). Auth runs before
// validation: an anonymous client learns nothing about the request schema.
router.post(
  "/movies",
  ...protect("admin"),
  validate("body", createMovieBodySchema),
  asyncHandler(createMovie),
);

router.get(
  "/movies/:id",
  validate("params", movieIdParamsSchema),
  asyncHandler(getMovieById),
);

// V1 video playback: presigned URL to object storage, viewer+ (V1-b). A safe method, so
// protect() skips the Origin check; same-origin requests carry the session cookie.
router.get(
  "/movies/:id/playback",
  ...protect("viewer"),
  validate("params", movieIdParamsSchema),
  asyncHandler(getMoviePlayback),
);

// V1.6 watch progress, viewer+. PUT/DELETE are state-changing: protect() checks Origin (the
// player sends them with fetch keepalive, which carries Origin like any same-origin fetch).
// No app rate limit on purpose: the limiter is fail-closed (Redis down → 503) and a heartbeat is
// cheap and free — losing progress while Redis is down would be the wrong trade. Bounded by the
// client's throttle (≥ 15 s while playing) and Envoy's local rate limit.
// LAB: simplified — production would add a fail-open per-user limit here.
router.get(
  "/movies/:id/progress",
  ...protect("viewer"),
  validate("params", movieIdParamsSchema),
  asyncHandler(getProgress),
);

router.put(
  "/movies/:id/progress",
  ...protect("viewer"),
  validate("params", movieIdParamsSchema),
  validate("body", progressBodySchema),
  asyncHandler(putProgress),
);

router.delete(
  "/movies/:id/progress",
  ...protect("viewer"),
  validate("params", movieIdParamsSchema),
  asyncHandler(deleteProgress),
);

router.patch(
  "/movies/:id",
  ...protect("admin"),
  validate("params", movieIdParamsSchema),
  validate("body", updateMovieBodySchema),
  asyncHandler(updateMovie),
);

router.delete(
  "/movies/:id",
  ...protect("admin"),
  validate("params", movieIdParamsSchema),
  asyncHandler(deleteMovie),
);

router.post(
  "/movies/:id/review",
  ...protect("viewer"),
  validate("params", movieIdParamsSchema),
  // Billable (the worker generates): every POST counts, also a 200 replay (P7.5).
  asyncHandler(rateLimit("movie_review")),
  asyncHandler(requestMovieReview),
);
