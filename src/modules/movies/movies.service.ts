import { REDIS } from "../../infrastructure/redis.ts";
import { logger as rootLogger } from "../../infrastructure/logger.ts";
import { cacheRequestsTotal } from "../../infrastructure/metrics.ts";
import { AppError } from "../../utils/errors.ts";
import {
  decodeMovieCursor,
  encodeMovieCursor,
  type MovieCursor,
} from "./cursor.ts";
import {
  moviesRepository,
  type UpdateMovieResult,
} from "./movies.repository.ts";
import type { IfMatch } from "./etag.ts";
import type { MovieDetailsRow } from "../../models/movies.ts";
import type { CreateMovieBody } from "./validation/create-movie.ts";

// LAB: simplified — these logs have no requestId (the service doesn't see `req`).
// Request-scoped context (AsyncLocalStorage / OpenTelemetry) is roadmap phase P6.
const logger = rootLogger.child({ component: "movies-service" });

// Extends AppError so errorHandler maps it to 400 (a plain Error became 500).
export class InvalidMoviesQueryError extends AppError {
  constructor(message: string) {
    super(message, { code: "VALIDATION_ERROR", statusCode: 400 });
    this.name = "InvalidMoviesQueryError";
  }
}

export class MovieService {
  async getMovies(query: {
    limit: number;
    cursor?: string | undefined;
    sort: "asc" | "desc";
  }) {
    const { limit, sort } = query;

    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidMoviesQueryError(
        "limit must be an integer between 1 and 100",
      );
    }

    let cursor: MovieCursor | null;

    try {
      cursor = decodeMovieCursor(query.cursor);
    } catch {
      throw new InvalidMoviesQueryError("cursor is invalid");
    }

    let cacheAvailable = true;
    let cacheKey: string | null = null;

    try {
      const listVersion = await REDIS.getMoviesListVersion();
      // Key schema `v2` (P13.4): the cached page shape gained `title`. A new prefix keeps old and
      // new pods apart during a rolling deploy — an old pod would otherwise fill the current list
      // version with title-less pages that new pods serve for a whole TTL. Old keys expire (≤ 75 s).
      cacheKey = `movies:v2:list:v${listVersion}:limit:${limit}:sort:${sort}:cursor:${cursor === null ? "first" : encodeMovieCursor(cursor)}`;
      const cached = await REDIS.get(cacheKey);
      if (cached !== null) {
        cacheRequestsTotal.inc({ cache: "movies_list", result: "hit" });
        return cached;
      }
      cacheRequestsTotal.inc({ cache: "movies_list", result: "miss" });
    } catch (error) {
      cacheAvailable = false;
      cacheKey = null;
      cacheRequestsTotal.inc({ cache: "movies_list", result: "error" });

      logger.error({ err: error }, "Movies cache read failed; using PostgreSQL");
    }

    // P3.6 (drill: docs/progress/postgres.md → P3.6b/c): a page that will be CACHED is read
    // from the primary. Filled from a lagging replica, it was stored under the freshly bumped
    // list version and served stale for a whole TTL after the replica caught up (50 ms of
    // lag → 71 s of stale lists). Nothing is cached when Redis fails, so that read stays on
    // the replica: staleness is then bounded by the lag, and the offload matters most then.
    // Cost: cache misses (~0.02% of list reads in P2.1) load the primary, incl. the miss
    // burst after each version bump (P2.5, not measured).
    const consistency = cacheAvailable && cacheKey !== null ? "strong" : "eventual";
    const page = await moviesRepository.getMovies(limit, cursor, sort, consistency);

    if (cacheAvailable && cacheKey !== null) {
      try {
        const jitter = Math.floor(Math.random() * 16);
        await REDIS.set(page, cacheKey, 60 + jitter);
      } catch (error) {
        // Не робимо успішний GET невдалим через запис у кеш.
        logger.error({ err: error }, "Movies cache write failed");
      }
    }

    return page;
  }

  async getMovieById(id: string): Promise<MovieDetailsRow | null> {
    // LAB: simplified — not cached; only the list is. A per-movie cache key would need its
    // own invalidation (outbox event per id), which the list version key doesn't cover.
    return moviesRepository.getMovieById(id);
  }

  async createMovie(body: CreateMovieBody): Promise<MovieDetailsRow> {
    const movie = await moviesRepository.createMovie({
      title: body.title,
      description: body.description ?? null,
      releaseYear: body.releaseYear,
      durationMinutes: body.durationMinutes,
      status: body.status,
    });

    // Best effort: зменшує звичайне вікно застарілого кешу.
    // Надійне повторення забезпечує outbox worker.
    try {
      await REDIS.invalidateMoviesList();
    } catch (error) {
      logger.error(
        { movieId: movie.id, err: error },
        "Immediate movies cache invalidation failed; outbox will retry",
      );
    }

    return movie;
  }

  async deleteMovie(id: string) {
    const movie = await moviesRepository.deleteMovie(id);

    if (!movie) {
      return null;
    }

    // Best effort: зменшує звичайне вікно застарілого кешу.
    // Надійне повторення забезпечує outbox worker.
    try {
      await REDIS.invalidateMoviesList();
    } catch (error) {
      logger.error(
        { movieId: id, err: error },
        "Immediate movies cache invalidation failed; outbox will retry",
      );
    }

    return movie;
  }

  async updateMovie(
    id: string,
    body: { status: string },
    ifMatch: IfMatch | null,
  ): Promise<UpdateMovieResult> {
    // "*" only requires the movie to exist — same as no precondition for an UPDATE by id.
    const expectedVersions = ifMatch?.kind === "versions" ? ifMatch.versions : null;

    const result = await moviesRepository.updateMovie(
      id,
      body.status,
      expectedVersions,
    );

    if (result.kind !== "updated") {
      return result;
    }

    // Best effort: зменшує звичайне вікно застарілого кешу.
    // Надійне повторення забезпечує outbox worker.
    try {
      await REDIS.invalidateMoviesList();
    } catch (error) {
      logger.error(
        { movieId: id, err: error },
        "Immediate movies cache invalidation failed; outbox will retry",
      );
    }

    return result;
  }
}
