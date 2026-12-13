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
  type MoviePage,
  type UpdateMovieResult,
} from "./movies.repository.ts";
import type { IfMatch } from "./etag.ts";
import type { MovieDetailsRow } from "../../models/movies.ts";
import type { CreateMovieBody } from "./validation/create-movie.ts";
import {
  runIdempotent,
  type IdempotencyContext,
  type IdempotentResult,
} from "../idempotency/idempotency.ts";
import {
  createdMovieResponse,
  deletedMovieResponse,
  updatedMovieResponse,
} from "./movies.responses.ts";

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
  }): Promise<MoviePage> {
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
        // Unchecked cast: only this method writes under this key prefix, and the prefix
        // version (`v2`) changes whenever the page shape does. LAB: simplified — no runtime
        // validation of cache hits (cost on every hit); a foreign writer to Redis is out of scope.
        return cached as MoviePage;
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

  async createMovie(
    body: CreateMovieBody,
    idempotency: IdempotencyContext | null = null,
  ): Promise<IdempotentResult<MovieDetailsRow>> {
    const result = await runIdempotent(
      idempotency,
      (client) =>
        moviesRepository.createMovie(
          {
            title: body.title,
            description: body.description ?? null,
            releaseYear: body.releaseYear,
            durationMinutes: body.durationMinutes,
            status: body.status,
          },
          client,
        ),
      createdMovieResponse,
    );

    // A replay wrote nothing: nothing to invalidate.
    if (result.kind === "replayed") {
      return result;
    }
    const movie = result.value;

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

    return result;
  }

  async deleteMovie(
    id: string,
    idempotency: IdempotencyContext | null = null,
  ): Promise<IdempotentResult<string | null>> {
    const result = await runIdempotent(
      idempotency,
      (client) => moviesRepository.deleteMovie(id, client),
      (deletedId) => (deletedId === null ? null : deletedMovieResponse()),
    );

    if (result.kind === "replayed" || result.value === null) {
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

  async updateMovie(
    id: string,
    body: { status: string },
    ifMatch: IfMatch | null,
    idempotency: IdempotencyContext | null = null,
  ): Promise<IdempotentResult<UpdateMovieResult>> {
    // "*" only requires the movie to exist — same as no precondition for an UPDATE by id.
    const expectedVersions = ifMatch?.kind === "versions" ? ifMatch.versions : null;

    const result = await runIdempotent(
      idempotency,
      (client) => moviesRepository.updateMovie(id, body.status, expectedVersions, client),
      // 404/412 wrote nothing: not stored, a retry re-evaluates the precondition.
      (outcome) => (outcome.kind === "updated" ? updatedMovieResponse(outcome.movie) : null),
    );

    if (result.kind === "replayed" || result.value.kind !== "updated") {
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
