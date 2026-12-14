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
  getMovies,
  updateMovie,
} from "../modules/movies/movies.controller.ts";
import { requestMovieReview } from "../modules/reviews/review-jobs.controller.ts";
import { rateLimit } from "../utils/rate-limit.ts";
import { protect } from "../modules/auth/auth.middleware.ts";
import { createMovieBodySchema } from "../modules/movies/validation/create-movie.ts";
import { movieIdParamsSchema } from "../modules/movies/validation/movie-id-params.ts";
import { updateMovieBodySchema } from "../modules/movies/validation/update-movie.ts";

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
