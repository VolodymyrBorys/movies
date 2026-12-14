import { REDIS } from "../../infrastructure/redis.ts";
import { logger as rootLogger } from "../../infrastructure/logger.ts";
import {
  cacheRequestsTotal,
  moviesRankScale,
  type CacheName,
} from "../../infrastructure/metrics.ts";
import { AppError } from "../../utils/errors.ts";
import {
  decodeMovieCursor,
  encodeMovieCursor,
  type MovieCursor,
} from "./cursor.ts";
import { decodeBoardCursor, encodeBoardCursor, type BoardCursor } from "./board-cursor.ts";
import {
  moviesRepository,
  type BoardPositionInput,
  type MoviePage,
  type UpdateMovieResult,
} from "./movies.repository.ts";
import type { IfMatch } from "./etag.ts";
import type { MovieDetailsRow, MovieStatus } from "../../models/movies.ts";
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

/** A board position that names the moved card itself as its neighbour. */
export class InvalidMoviePositionError extends AppError {
  constructor(message: string) {
    super(message, { code: "VALIDATION_ERROR", statusCode: 400 });
    this.name = "InvalidMoviePositionError";
  }
}

export class MovieService {
  async getMovies(query: {
    limit: number;
    cursor?: string | undefined;
    sort: "asc" | "desc" | "rank";
    status?: MovieStatus | undefined;
  }): Promise<MoviePage> {
    const { limit, sort } = query;

    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidMoviesQueryError(
        "limit must be an integer between 1 and 100",
      );
    }

    if (sort === "rank") {
      // The schema already requires status with sort=rank; re-checked for direct callers.
      if (query.status === undefined) {
        throw new InvalidMoviesQueryError("status is required with sort=rank");
      }
      return this.getBoardColumn(query.status, limit, query.cursor);
    }

    let cursor: MovieCursor | null;

    try {
      cursor = decodeMovieCursor(query.cursor);
    } catch {
      throw new InvalidMoviesQueryError("cursor is invalid");
    }

    // Key schema `v2` (P13.4): the cached page shape gained `title`. A new prefix keeps old and
    // new pods apart during a rolling deploy — an old pod would otherwise fill the current list
    // version with title-less pages that new pods serve for a whole TTL. Old keys expire (≤ 75 s).
    return this.cachedPage(
      "movies_list",
      (listVersion) =>
        `movies:v2:list:v${listVersion}:limit:${limit}:sort:${sort}:cursor:${cursor === null ? "first" : encodeMovieCursor(cursor)}`,
      (consistency) => moviesRepository.getMovies(limit, cursor, sort, consistency),
    );
  }

  /**
   * One board column (GET /v1/movies?status=&sort=rank). Cached like the list and under the
   * SAME list version key: every movie write (incl. a board move) bumps it, so one invalidation
   * covers list and board pages. Own prefix `board`: a column page never collides with a list page.
   * v3 (B3, 2026-12-14): items gained `rank`; v2 pages (without it) are never read again and
   * expire by their TTL.
   */
  private async getBoardColumn(
    status: MovieStatus,
    limit: number,
    rawCursor: string | undefined,
  ): Promise<MoviePage> {
    let cursor: BoardCursor | null;
    try {
      cursor = decodeBoardCursor(rawCursor);
    } catch {
      throw new InvalidMoviesQueryError("cursor is invalid");
    }

    return this.cachedPage(
      "movies_board",
      (listVersion) =>
        `movies:v3:board:v${listVersion}:status:${status}:limit:${limit}:cursor:${cursor === null ? "first" : encodeBoardCursor(cursor)}`,
      (consistency) => moviesRepository.getBoardColumn(status, limit, cursor, consistency),
    );
  }

  /**
   * Read-through cache of one page under the current list version. Redis failure → the page is
   * served from PostgreSQL (replica) and not cached; a cache SET failure never fails the GET.
   */
  private async cachedPage(
    cache: CacheName,
    keyFor: (listVersion: string) => string,
    load: (consistency: "eventual" | "strong") => Promise<MoviePage>,
  ): Promise<MoviePage> {
    let cacheAvailable = true;
    let cacheKey: string | null = null;

    try {
      const listVersion = await REDIS.getMoviesListVersion();
      cacheKey = keyFor(listVersion);
      const cached = await REDIS.get(cacheKey);
      if (cached !== null) {
        cacheRequestsTotal.inc({ cache, result: "hit" });
        // Unchecked cast: only this method writes under these key prefixes, and the prefix
        // version (`v2`) changes whenever the page shape does. LAB: simplified — no runtime
        // validation of cache hits (cost on every hit); a foreign writer to Redis is out of scope.
        return cached as MoviePage;
      }
      cacheRequestsTotal.inc({ cache, result: "miss" });
    } catch (error) {
      cacheAvailable = false;
      cacheKey = null;
      cacheRequestsTotal.inc({ cache, result: "error" });

      logger.error({ err: error, cache }, "Movies cache read failed; using PostgreSQL");
    }

    // P3.6 (drill: docs/progress/postgres.md → P3.6b/c): a page that will be CACHED is read
    // from the primary. Filled from a lagging replica, it was stored under the freshly bumped
    // list version and served stale for a whole TTL after the replica caught up (50 ms of
    // lag → 71 s of stale lists). Nothing is cached when Redis fails, so that read stays on
    // the replica: staleness is then bounded by the lag, and the offload matters most then.
    // Cost: cache misses (~0.02% of list reads in P2.1) load the primary, incl. the miss
    // burst after each version bump (P2.5, not measured).
    const consistency = cacheAvailable && cacheKey !== null ? "strong" : "eventual";
    const page = await load(consistency);

    if (cacheAvailable && cacheKey !== null) {
      try {
        const jitter = Math.floor(Math.random() * 16);
        await REDIS.set(page, cacheKey, 60 + jitter);
      } catch (error) {
        // Не робимо успішний GET невдалим через запис у кеш.
        logger.error({ err: error, cache }, "Movies cache write failed");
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
    body: { status: string; position?: BoardPositionInput | undefined },
    ifMatch: IfMatch | null,
    idempotency: IdempotencyContext | null = null,
  ): Promise<IdempotentResult<UpdateMovieResult>> {
    // "*" only requires the movie to exist — same as no precondition for an UPDATE by id.
    const expectedVersions = ifMatch?.kind === "versions" ? ifMatch.versions : null;

    const { position } = body;
    if (position !== undefined) {
      const self = id.toLowerCase();
      if (position.aboveId === self || position.belowId === self) {
        throw new InvalidMoviePositionError("a card can't be its own neighbour");
      }
    }

    const result = await runIdempotent(
      idempotency,
      (client) =>
        moviesRepository.updateMovie(id, body.status, expectedVersions, client, position),
      // 404/409/412 wrote nothing: not stored, a retry re-evaluates the precondition.
      (outcome) => (outcome.kind === "updated" ? updatedMovieResponse(outcome.movie) : null),
    );

    if (result.kind === "replayed" || result.value.kind !== "updated") {
      return result;
    }

    if (result.value.rankScale !== null) {
      moviesRankScale.observe(result.value.rankScale);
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
