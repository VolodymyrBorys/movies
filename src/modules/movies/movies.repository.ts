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
import { encodeBoardCursor, type BoardCursor } from "./board-cursor.ts";

/** One row of GET /v1/movies (P13.4: `title` added for the UI list). */
export interface MovieListItem {
  id: string;
  title: string;
  status: MovieStatus;
  version: number;
  /**
   * Board read only (`sort=rank`, live board B3): numeric as PostgreSQL text — a client places a
   * card from a live event (B2) among loaded cards by it; a JS number would round it.
   */
  rank?: string;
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

/**
 * Board rank (migration 1797232821405) of a card placed at the TOP of its status column without
 * an explicit position: a new movie, or a status change from the details page. Ranks ascend
 * from the top; the backfill numbers existing cards 1..N, so this always-negative, decreasing
 * value puts the card above every backfilled one and above earlier "top" cards.
 * Time-based instead of `min(rank) - 1`: reads nothing (no (status, rank) index exists before
 * the index step, so min() would scan the table on every write) and two concurrent writers
 * can't compute the same "min - 1". Equal microseconds tie → ORDER BY rank, id breaks it.
 * DB clock, not the pod's: one primary, no skew between API pods. extract() is numeric (PG 14+).
 */
const TOP_OF_COLUMN_RANK_SQL = "-extract(epoch FROM clock_timestamp())";

export type UpdateMovieResult =
  /** rankScale: digits after the point of the rank written by a positioned move, else null. */
  | { kind: "updated"; movie: MovieRow; rankScale: number | null }
  | { kind: "not_found" }
  | { kind: "version_mismatch" }
  /** A neighbour of `position` is missing, in another column, unranked, or above/below are inverted. */
  | { kind: "position_conflict"; reason: string };

/** Neighbours of a board move (top → bottom), lower-case ids; null = column edge. */
export interface BoardPositionInput {
  aboveId: string | null;
  belowId: string | null;
}

interface UpdatedMovieRow extends QueryResultRow {
  id: string;
  status: string;
  version: number;
  rank_scale: number | null;
}

interface NeighbourRow extends QueryResultRow {
  above_status: string | null;
  above_rank: string | null;
  below_status: string | null;
  below_rank: string | null;
  inverted: boolean | null;
}

interface BoardListRow extends MovieListItem, QueryResultRow {
  /** rank as PostgreSQL numeric text; used only to build the cursor. */
  cursor_rank: string;
}

/**
 * New rank from the neighbours' current ranks (passed as numeric TEXT: a JS number would round
 * long fractions). Midpoint as `(a + b) * 0.5`, not `/ 2`: numeric division rounds to a scale
 * chosen by PostgreSQL (≥ 16 significant digits but never more than the inputs' scale once that
 * is larger), so a deep bisection could round onto a neighbour; multiplication is exact (scale
 * = sum of scales → at most one digit more). trim_scale (PG 13+) drops trailing zeros: shorter
 * ranks, shorter cursors.
 * One neighbour = "directly below `above`" / "directly above `below`", not "one step beyond":
 * the client may have loaded only part of the column, so a card dropped after the last loaded
 * one must not jump over unloaded cards ranked in (above, above + 1). The other side is the
 * next/previous card in the database (one index probe on (status, rank, id); the moved card
 * itself excluded); only when there is none, one step (1) beyond.
 * Placeholders: $1 = moved card id, $2 = target status (the UPDATE's own), $4 = neighbour rank.
 */
function rankFromNeighbours(
  above: string | null,
  below: string | null,
): { sql: string; params: string[] } {
  if (above !== null && below !== null) {
    return { sql: "trim_scale(($4::numeric + $5::numeric) * 0.5)", params: [above, below] };
  }
  if (above !== null) {
    return {
      sql: `COALESCE(
        trim_scale(($4::numeric + (SELECT min(n.rank) FROM movies AS n
          WHERE n.status = $2::text AND n.rank > $4::numeric AND n.id <> $1)) * 0.5),
        trim_scale($4::numeric + 1))`,
      params: [above],
    };
  }
  if (below !== null) {
    return {
      sql: `COALESCE(
        trim_scale(((SELECT max(p.rank) FROM movies AS p
          WHERE p.status = $2::text AND p.rank < $4::numeric AND p.id <> $1) + $4::numeric) * 0.5),
        trim_scale($4::numeric - 1))`,
      params: [below],
    };
  }
  return { sql: TOP_OF_COLUMN_RANK_SQL, params: [] };
}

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
   * One board column: movies of `status` in board order (rank, id), keyset on (rank, id) —
   * index movies_status_rank_id_idx; id breaks rank ties so the order is total.
   * `rank IS NOT NULL`: before the backfill a NULL rank sorts last and no keyset comparison
   * can pass it, so such rows would show on a short first page only; after the NOT NULL step
   * the condition is redundant (PG 17 drops it in planning). List item shape + `rank` (B3).
   */
  async getBoardColumn(
    status: MovieStatus,
    limit: number,
    cursor: BoardCursor | null,
    consistency: Consistency = "eventual",
  ): Promise<MoviePage> {
    const columns = "id, title, status, version, rank::text AS cursor_rank";
    const sql =
      cursor === null
        ? `
          SELECT ${columns}
          FROM movies
          WHERE status = $1 AND rank IS NOT NULL
          ORDER BY rank, id
          LIMIT $2
        `
        : `
          SELECT ${columns}
          FROM movies
          WHERE status = $1 AND rank IS NOT NULL
            AND (rank, id) > ($3::numeric, $4::uuid)
          ORDER BY rank, id
          LIMIT $2
        `;
    const params =
      cursor === null ? [status, limit + 1] : [status, limit + 1, cursor.rank, cursor.id];

    const result =
      consistency === "eventual"
        ? await PG.readQuery<BoardListRow>(sql, params)
        : await PG.writeQuery<BoardListRow>(sql, params);

    const hasMore = result.rows.length > limit;
    const page = result.rows.slice(0, limit);
    const last = page[page.length - 1];

    return {
      data: page.map(({ cursor_rank, ...movie }) => ({ ...movie, rank: cursor_rank })),
      hasMore,
      nextCursor:
        hasMore && last ? encodeBoardCursor({ rank: last.cursor_rank, id: last.id }) : null,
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
          INSERT INTO movies (title, description, release_year, duration_minutes, status, version, rank)
          VALUES ($1, $2, $3, $4, $5, 1, ${TOP_OF_COLUMN_RANK_SQL})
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
   * @param position board move: the card goes between these neighbours of the `status`
   *   column (rank from their current ranks). Absent: a status change puts the card on top of
   *   the new column, the same status keeps its rank.
   */
  async updateMovie(
    id: string,
    status: string,
    expectedVersions: number[] | null,
    client?: PoolClient,
    position?: BoardPositionInput,
  ): Promise<UpdateMovieResult> {
    return inTransaction(client, async (client) => {
      let rankSql = `CASE WHEN status IS DISTINCT FROM $2::text THEN ${TOP_OF_COLUMN_RANK_SQL} ELSE rank END`;
      let rankParams: string[] = [];

      if (position !== undefined) {
        // Neighbours are read without locks. A neighbour moved by a concurrent transaction
        // after this read only makes the card land next to its old place (still a valid,
        // finite rank). Two cards dropped into the same gap at once get the same midpoint →
        // equal ranks, ordered by id. FOR SHARE on the neighbours would close the first case
        // but lets two crossing moves (X next to A while A moves next to X) deadlock.
        // LAB: simplified — accepted for a board; a strict order would serialise moves per column.
        const neighbours = await this.readNeighbours(client, status, position);
        if (typeof neighbours === "string") {
          return { kind: "position_conflict", reason: neighbours };
        }
        ({ sql: rankSql, params: rankParams } = rankFromNeighbours(
          neighbours.above,
          neighbours.below,
        ));
      }

      // Compare-and-set in ONE statement. Under READ COMMITTED a concurrent UPDATE of the
      // same row makes this one wait for the row lock, then re-check the WHERE against the
      // committed new version (EvalPlanQual): the loser sees version + 1 → 0 rows → 412.
      // A separate SELECT version → compare in JS → UPDATE would race (both read "1").
      // Rank without a position: a card moving to another column lands on top of it; the same
      // status (the API allows a no-op PATCH) keeps its place. `status` on the right of SET is
      // the old value.
      // $2 is cast to text at EVERY use: movies.status is varchar(50), so a bare `SET status = $2`
      // deduces varchar while `status IS DISTINCT FROM $2` / `n.status = $2` (varchar has no
      // operators of its own, it uses text's) deduce text → 42P08 "inconsistent types deduced
      // for parameter $2" → every PATCH a 500.
      const result = await client.query<UpdatedMovieRow>(
        `
          UPDATE movies
          SET status = $2::text,
              rank = ${rankSql},
              version = version + 1
          WHERE id = $1
            AND ($3::int[] IS NULL OR version = ANY($3::int[]))
          RETURNING id, status, version, scale(rank) AS rank_scale
        `,
        [id, status, expectedVersions, ...rankParams],
      );

      const row = result.rows[0];

      if (row) {
        await this.enqueueListInvalidation(client, id);
        const { rank_scale: rankScale, ...movie } = row;
        return {
          kind: "updated",
          // Response shape unchanged ({id, status, version}); MovieRow is the loose row type.
          movie: movie as MovieRow,
          rankScale: position === undefined ? null : rankScale,
        };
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

  /** Current ranks of the given neighbours, or why they can't place a card in `status`. */
  private async readNeighbours(
    client: PoolClient,
    status: string,
    position: BoardPositionInput,
  ): Promise<{ above: string | null; below: string | null } | string> {
    if (position.aboveId === null && position.belowId === null) {
      return { above: null, below: null };
    }

    // One row whatever is given: LEFT JOINs on a constant row; a missing neighbour → NULLs.
    const result = await client.query<NeighbourRow>(
      `
        SELECT a.status AS above_status, a.rank::text AS above_rank,
               b.status AS below_status, b.rank::text AS below_rank,
               a.rank > b.rank AS inverted
        FROM (SELECT 1) AS one
        LEFT JOIN movies AS a ON a.id = $1::uuid
        LEFT JOIN movies AS b ON b.id = $2::uuid
      `,
      [position.aboveId, position.belowId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("neighbour query returned no row");

    for (const [side, givenId, rowStatus, rank] of [
      ["above", position.aboveId, row.above_status, row.above_rank],
      ["below", position.belowId, row.below_status, row.below_rank],
    ] as const) {
      if (givenId === null) continue;
      if (rowStatus === null) return `${side} neighbour not found`;
      if (rowStatus !== status) return `${side} neighbour is not in the ${status} column`;
      if (rank === null) return `${side} neighbour has no rank yet`;
    }
    // Equal ranks (a tie) are allowed: the card gets the same rank, ordered by id.
    if (row.inverted === true) return "above neighbour is below the below neighbour";

    return {
      above: position.aboveId === null ? null : row.above_rank,
      below: position.belowId === null ? null : row.below_rank,
    };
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
