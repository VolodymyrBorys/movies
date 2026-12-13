import type { PoolClient, QueryResultRow } from "pg";
import type {
  MovieDetailsRow,
  MovieRow,
  MovieSort,
  MovieStatus,
} from "../../models/movies.ts";
import { PG } from "../../infrastructure/postgres.ts";
import { utcTimestampSql } from "../../utils/sql-dates.ts";
import { encodeMovieCursor, type MovieCursor } from "./cursor.ts";

/** One row of GET /v1/movies (P13.4: `title` added for the UI list). */
export interface MovieListItem {
  id: string;
  title: string;
  status: MovieStatus;
  version: number;
}

export interface MoviePage {
  data: MovieListItem[];
  hasMore: boolean;
  nextCursor: string | null;
}

type Consistency = "eventual" | "strong";

/** Row of listMovieSummaries (node-pg: smallint → number). */
export interface MovieSummaryRow {
  id: string;
  title: string;
  release_year: number;
  status: string;
  /** RFC 3339 UTC with microseconds (CREATED_AT_UTC_SQL). */
  created_at: string;
}

interface MovieListRow extends MovieListItem, QueryResultRow {
  /** created_at as UTC text with microseconds; used only to build the cursor. */
  cursor_created_at: string;
}

// The API date format (see utcTimestampSql), used for response fields and the cursor alike.
const CREATED_AT_UTC_SQL = utcTimestampSql("created_at");

const MOVIE_DETAILS_COLUMNS = `id, title, description, release_year, duration_minutes, ${CREATED_AT_UTC_SQL} AS created_at, status, version`;

export type UpdateMovieResult =
  | { kind: "updated"; movie: MovieRow }
  | { kind: "not_found" }
  | { kind: "version_mismatch" };

export interface NewMovie {
  title: string;
  description: string | null;
  releaseYear: number;
  durationMinutes: number;
  status: string;
}

/** Runs `work` in the caller's transaction when given one, otherwise in a new transaction. */
function inTransaction<T>(
  client: PoolClient | undefined,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return client === undefined ? PG.transaction(work) : work(client);
}

class MoviesRepository {
  private async enqueueListInvalidation(
    client: PoolClient,
    movieId: string,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO cache_invalidation_outbox (
          aggregate_type,
          aggregate_id,
          event_type
        )
        VALUES ($1, $2, $3)
      `,
      ["movie", movieId, "movies.list.invalidate"],
    );
  }

  async getMovies(
    limit: number,
    cursor: MovieCursor | null,
    sort: MovieSort,
    consistency: Consistency = "eventual",
  ): Promise<MoviePage> {
    // Keyset on (created_at, id): id breaks ties between equal created_at values.
    // Both columns use the same direction, so the row comparison matches
    // movies_created_at_id_idx (created_at DESC, id DESC); ASC scans it backward.
    const direction = sort === "asc" ? "ASC" : "DESC";
    const operator = sort === "asc" ? ">" : "<";

    const sql =
      cursor === null
        ? `
          SELECT id, title, status, version, ${CREATED_AT_UTC_SQL} AS cursor_created_at
          FROM movies
          ORDER BY created_at ${direction}, id ${direction}
          LIMIT $1
        `
        : `
          SELECT id, title, status, version, ${CREATED_AT_UTC_SQL} AS cursor_created_at
          FROM movies
          WHERE (created_at, id) ${operator} ($1::timestamptz, $2::uuid)
          ORDER BY created_at ${direction}, id ${direction}
          LIMIT $3
        `;

    const params =
      cursor === null
        ? [limit + 1]
        : [cursor.createdAt, cursor.id, limit + 1];

    const result =
      consistency === "eventual"
        ? await PG.readQuery<MovieListRow>(sql, params)
        : await PG.writeQuery<MovieListRow>(sql, params);

    const hasMore = result.rows.length > limit;
    const page = result.rows.slice(0, limit);
    const last = page[page.length - 1];

    return {
      // Response shape unchanged: the cursor helper column is not exposed.
      data: page.map(({ cursor_created_at: _omit, ...movie }) => movie),
      hasMore,
      nextCursor:
        hasMore && last
          ? encodeMovieCursor({ createdAt: last.cursor_created_at, id: last.id })
          : null,
    };
  }

  /**
   * Newest/oldest movies with the fields a reader needs (P8 agent tool `listMovies`). The
   * API list (getMovies) returns only id/title/status/version (title since P13.4).
   * Same ORDER BY as getMovies → same index (movies_created_at_id_idx); first page only.
   * Replica: a list may lag like the cached API list does.
   */
  async listMovieSummaries(limit: number, sort: MovieSort): Promise<MovieSummaryRow[]> {
    const direction = sort === "asc" ? "ASC" : "DESC";
    const result = await PG.readQuery<MovieSummaryRow>(
      `
        SELECT id, title, release_year, status, ${CREATED_AT_UTC_SQL} AS created_at
        FROM movies
        ORDER BY created_at ${direction}, id ${direction}
        LIMIT $1
      `,
      [limit],
    );
    return result.rows;
  }

  async getMovieById(id: string): Promise<MovieDetailsRow | null> {
    // Primary, not the replica: this is a read-after-write path (POST → Location → GET,
    // and in C5 GET → ETag → PATCH If-Match). A lagging replica would return a false 404
    // or a stale version (→ false 412).
    // LAB: simplified — production could serve it from the replica with read-your-writes
    // (client carries the commit LSN, replica waits for replay); replica exercise in P3.
    const result = await PG.writeQuery<MovieDetailsRow>(
      `
        SELECT ${MOVIE_DETAILS_COLUMNS}
        FROM movies
        WHERE id = $1
      `,
      [id],
    );

    return result.rows[0] ?? null;
  }

  /** @param client run inside this transaction (P10.7 idempotency); otherwise its own one. */
  async createMovie(movie: NewMovie, client?: PoolClient): Promise<MovieDetailsRow> {
    // Not idempotent by itself: a retry without an Idempotency-Key creates a duplicate
    // (P10.7: the key is claimed in the same transaction, src/modules/idempotency/).
    return inTransaction(client, async (client) => {
      const result = await client.query<MovieDetailsRow>(
        `
          INSERT INTO movies (title, description, release_year, duration_minutes, status, version)
          VALUES ($1, $2, $3, $4, $5, 1)
          RETURNING ${MOVIE_DETAILS_COLUMNS}
        `,
        [
          movie.title,
          movie.description,
          movie.releaseYear,
          movie.durationMinutes,
          movie.status,
        ],
      );

      const created = result.rows[0];

      if (!created) {
        // INSERT ... RETURNING always yields one row; reaching this is a driver/DB bug.
        throw new Error("INSERT INTO movies returned no row");
      }

      await this.enqueueListInvalidation(client, created.id);

      return created;
    });
  }

  /**
   * @param expectedVersions null = no precondition; otherwise the row must currently have
   *   one of these versions (empty array never matches).
   */
  async updateMovie(
    id: string,
    status: string,
    expectedVersions: number[] | null,
    client?: PoolClient,
  ): Promise<UpdateMovieResult> {
    return inTransaction(client, async (client) => {
      // Compare-and-set in ONE statement. Under READ COMMITTED a concurrent UPDATE of the
      // same row makes this one wait for the row lock, then re-check the WHERE against the
      // committed new version (EvalPlanQual): the loser sees version + 1 → 0 rows → 412.
      // A separate SELECT version → compare in JS → UPDATE would race (both read "1").
      const result = await client.query<MovieRow>(
        `
          UPDATE movies
          SET status = $2,
              version = version + 1
          WHERE id = $1
            AND ($3::int[] IS NULL OR version = ANY($3::int[]))
          RETURNING id, status, version
        `,
        [id, status, expectedVersions],
      );

      const movie = result.rows[0];

      if (movie) {
        await this.enqueueListInvalidation(client, id);
        return { kind: "updated", movie };
      }

      if (expectedVersions === null) {
        return { kind: "not_found" };
      }

      // 0 rows with a precondition: missing row or version mismatch — tell them apart.
      // Nothing was written, so no outbox event either way.
      const exists = await client.query("SELECT 1 FROM movies WHERE id = $1", [id]);

      return exists.rows.length > 0
        ? { kind: "version_mismatch" }
        : { kind: "not_found" };
    });
  }

  async deleteMovie(id: string, client?: PoolClient): Promise<string | null> {
    return inTransaction(client, async (client) => {
      const result = await client.query<{ id: string }>(
        `
          DELETE FROM movies
          WHERE id = $1
          RETURNING id
        `,
        [id],
      );

      const deleted = result.rows[0];

      if (!deleted) {
        return null;
      }

      await this.enqueueListInvalidation(client, deleted.id);

      return deleted.id;
    });
  }
}

export const moviesRepository = new MoviesRepository();
