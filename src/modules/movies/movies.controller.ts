import type { Request, Response } from "express";
import type { GetMoviesQuery } from "./validation/get-movies.ts";
import type { CreateMovieBody } from "./validation/create-movie.ts";
import { MovieService } from "./movies.service.ts";
import type { UpdateMovieBody } from "./validation/update-movie.ts";
import type { MovieIdParams } from "./validation/movie-id-params.ts";
import { movieEtag, parseIfMatch } from "./etag.ts";
import {
  createdMovieResponse,
  deletedMovieResponse,
  updatedMovieResponse,
} from "./movies.responses.ts";
import {
  idempotencyFromRequest,
  sendStoredResponse,
} from "../idempotency/idempotency-http.ts";
import { mediaConfig } from "../../config/media.ts";
import { createPlaybackUrlSigner } from "../media/playback-url.ts";
import { AppError } from "../../utils/errors.ts";

const moviesService = new MovieService();
const playbackSigner = mediaConfig === null ? null : createPlaybackUrlSigner(mediaConfig);

const movieNotFound = {
  error: {
    code: "MOVIE_NOT_FOUND",
    message: "Movie not found",
  },
} as const;

export const getMovies = async (_req: Request, res: Response) => {
  const query = res.locals.validatedQuery as GetMoviesQuery;
  const movies = await moviesService.getMovies(query);
  res.status(200).json(movies);
};

export const createMovie = async (req: Request, res: Response) => {
  const body = res.locals.validatedBody as CreateMovieBody;
  // Throws InvalidIdempotencyKeyError (400) before any storage access.
  const idempotency = idempotencyFromRequest(req, res, {
    route: "movies_create",
    resourceId: null,
    body,
    ifMatch: null,
  });

  const result = await moviesService.createMovie(body, idempotency);

  if (result.kind === "replayed") {
    sendStoredResponse(res, result.response, true);
    return;
  }
  sendStoredResponse(res, createdMovieResponse(result.value), false);
};

export const getMovieById = async (_req: Request, res: Response) => {
  const { id } = res.locals.validatedParams as MovieIdParams;

  const movie = await moviesService.getMovieById(id);

  if (!movie) {
    res.status(404).json(movieNotFound);
    return;
  }

  // Express answers a matching If-None-Match with 304 (req.fresh) once ETag is set.
  res.set("ETag", movieEtag(movie.version)).status(200).json({ data: movie });
};

/**
 * V1 playback: a short-lived presigned URL; the video bytes never pass through the API.
 * The URL is a bearer credential: `no-store` (no shared or browser cache), never logged.
 */
export const getMoviePlayback = async (_req: Request, res: Response) => {
  if (mediaConfig === null || playbackSigner === null) {
    // Checked before the DB: an unconfigured API answers the same for every id.
    throw new AppError("Video playback is not configured", {
      code: "MEDIA_NOT_CONFIGURED",
      statusCode: 503,
      expose: true,
    });
  }

  const { id } = res.locals.validatedParams as MovieIdParams;
  // Primary (read-after-write: a movie just created must not 404). Existence only.
  const movie = await moviesService.getMovieById(id);

  res.set("Cache-Control", "no-store");
  if (!movie) {
    res.status(404).json(movieNotFound);
    return;
  }

  // LAB: simplified — V1 plays one shared sample for every movie; V3 looks up the movie's own
  // asset (media_assets) and answers 404/409 while it is not ready.
  const playback = await playbackSigner.sign(mediaConfig.sampleKey);
  res.status(200).json({
    data: {
      url: playback.url,
      expiresAt: playback.expiresAt,
      expiresInSeconds: playback.expiresInSeconds,
      contentType: "video/mp4",
    },
  });
};

export const updateMovie = async (req: Request, res: Response) => {
  const { id } = res.locals.validatedParams as MovieIdParams;
  const body = res.locals.validatedBody as UpdateMovieBody;
  // Throws InvalidIfMatchError / InvalidIdempotencyKeyError (400) before any storage access.
  const ifMatch = parseIfMatch(req.get("if-match"));
  const idempotency = idempotencyFromRequest(req, res, {
    route: "movies_update",
    resourceId: id,
    body,
    ifMatch,
  });

  const result = await moviesService.updateMovie(id, body, ifMatch, idempotency);

  if (result.kind === "replayed") {
    // The stored 200 of the first request, even if the movie changed since (RFC: the
    // outcome of THIS request); the client re-reads with GET for the current state.
    sendStoredResponse(res, result.response, true);
    return;
  }

  const outcome = result.value;
  switch (outcome.kind) {
    case "updated":
      sendStoredResponse(res, updatedMovieResponse(outcome.movie), false);
      return;
    case "version_mismatch":
      res.status(412).json({
        error: {
          code: "PRECONDITION_FAILED",
          message: "Movie was modified; fetch it again and retry with the new ETag",
        },
      });
      return;
    case "position_conflict":
      // The client's view of the column is stale (a neighbour moved, was deleted, or the
      // two are no longer in that order): reload the column and drop again. Nothing written.
      res.status(409).json({
        error: { code: "POSITION_CONFLICT", message: outcome.reason },
      });
      return;
    case "not_found":
      // LAB: RFC 9110 evaluates If-Match on a missing resource as false (→ 412); 404 is
      // returned instead because it tells the client more. Document it in the API contract.
      res.status(404).json(movieNotFound);
      return;
  }
};

export const deleteMovie = async (req: Request, res: Response) => {
  const { id } = res.locals.validatedParams as MovieIdParams;
  const idempotency = idempotencyFromRequest(req, res, {
    route: "movies_delete",
    resourceId: id,
    body: null,
    ifMatch: null,
  });

  const result = await moviesService.deleteMovie(id, idempotency);

  if (result.kind === "replayed") {
    // A retried DELETE after a lost 204 gets 204 again, not 404.
    sendStoredResponse(res, result.response, true);
    return;
  }

  if (result.value === null) {
    res.status(404).json(movieNotFound);
    return;
  }

  sendStoredResponse(res, deletedMovieResponse(), false);
};
