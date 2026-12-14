import type { Request, Response } from "express";
import { playbackProgressWritesTotal } from "../../infrastructure/metrics.ts";
import type { MovieIdParams } from "../movies/validation/movie-id-params.ts";
import { unauthenticated } from "../auth/auth.middleware.ts";
import type { ProgressBody } from "./progress-validation.ts";
import { progressRepository } from "./progress.repository.ts";

// V1.6 watch progress, per signed-in user. Mounted behind protect("viewer"): authUser is set.
// Never cached (`no-store`): the value changes every heartbeat and is per user.

function userId(res: Response): string {
  const user = res.locals.authUser;
  if (user === undefined) throw unauthenticated(); // protect() missing on the route: fail closed
  return user.id;
}

/** 200 {data: progress} or 200 {data: null} — "nothing saved" is not an error (no 404 noise). */
export const getProgress = async (_req: Request, res: Response) => {
  const { id } = res.locals.validatedParams as MovieIdParams;
  const progress = await progressRepository.get(userId(res), id);
  res.set("Cache-Control", "no-store").status(200).json({ data: progress });
};

/**
 * Heartbeat. 204 also when the write was stale (an older heartbeat of the same session): the
 * client has nothing to fix, the stored value is already newer. 404 only for a missing movie.
 * Idempotent: a retry of the same body is `stale` (same seq), a no-op.
 */
export const putProgress = async (_req: Request, res: Response) => {
  const { id } = res.locals.validatedParams as MovieIdParams;
  const body = res.locals.validatedBody as ProgressBody;
  const outcome = await progressRepository.upsert(userId(res), id, body);
  playbackProgressWritesTotal.inc({ outcome });

  if (outcome === "not_found") {
    res.status(404).json({ error: { code: "MOVIE_NOT_FOUND", message: "Movie not found" } });
    return;
  }
  res.status(204).end();
};

/** Watched to the end (or "start over"): forget the position. 204 also when nothing was stored. */
export const deleteProgress = async (_req: Request, res: Response) => {
  const { id } = res.locals.validatedParams as MovieIdParams;
  await progressRepository.delete(userId(res), id);
  res.status(204).end();
};
