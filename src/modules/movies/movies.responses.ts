// 2xx responses of the movie writes, built once: sent on the first request and stored with an
// Idempotency-Key for replays (P10.7), so a replay is the same response, not a re-rendering.

import type { MovieDetailsRow, MovieRow } from "../../models/movies.ts";
import type { StoredResponse } from "../idempotency/idempotency.ts";
import { movieEtag } from "./etag.ts";

export function createdMovieResponse(movie: MovieDetailsRow): StoredResponse {
  return {
    statusCode: 201,
    body: { data: movie },
    headers: { Location: `/v1/movies/${movie.id}`, ETag: movieEtag(movie.version) },
  };
}

export function updatedMovieResponse(movie: MovieRow): StoredResponse {
  return {
    statusCode: 200,
    body: { data: movie },
    headers: { ETag: movieEtag(movie.version) },
  };
}

export function deletedMovieResponse(): StoredResponse {
  return { statusCode: 204, body: null, headers: {} };
}
