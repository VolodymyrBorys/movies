import { HttpClient, HttpParams, type HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { map, type Observable } from 'rxjs';
import { ApiError, CLIENT_ERROR_CODES } from './api-error';
import type {
  MovieDetails,
  MoviePage,
  MovieResponse,
  MovieListSort,
  MovieStatus,
  MovieStatusUpdate,
  MovieStatusUpdateResponse,
  Playback,
  PlaybackResponse,
  ProgressUpdate,
  ReviewJob,
  ReviewJobResponse,
  UpdateMovieBody,
  WatchProgress,
  WatchProgressResponse,
} from './api.types';

export interface MovieListQuery {
  /** 1–100, server default 20. */
  limit?: number;
  cursor?: string;
  /** 'rank' = one board column: requires `status`. */
  sort?: MovieListSort;
  status?: MovieStatus;
}

/** A movie together with its strong ETag (`"<version>"`), needed for `If-Match` on PATCH. */
export interface VersionedMovie {
  movie: MovieDetails;
  etag: string;
}

/** Result of a successful PATCH: the new status/version and the new ETag for the next PATCH. */
export interface VersionedStatusUpdate {
  update: MovieStatusUpdate;
  etag: string;
}

export interface ReviewRequestResult {
  job: ReviewJob;
  /** false = 200: a review for this movie version already succeeded; true = 202: poll the job. */
  accepted: boolean;
}

@Injectable({ providedIn: 'root' })
export class MoviesApi {
  private readonly http = inject(HttpClient);

  list(query: MovieListQuery = {}): Observable<MoviePage> {
    let params = new HttpParams();
    if (query.limit !== undefined) params = params.set('limit', query.limit);
    if (query.cursor !== undefined) params = params.set('cursor', query.cursor);
    if (query.sort !== undefined) params = params.set('sort', query.sort);
    if (query.status !== undefined) params = params.set('status', query.status);
    return this.http.get<MoviePage>('/v1/movies', { params });
  }

  get(id: string): Observable<VersionedMovie> {
    return this.http
      .get<MovieResponse>(`/v1/movies/${encodeURIComponent(id)}`, { observe: 'response' })
      .pipe(map(toVersionedMovie));
  }

  /**
   * PATCH with `If-Match`: 412 PRECONDITION_FAILED (ApiError) means someone else changed the movie
   * since `etag` was read — reload, show the current state, let the user decide. Never retried here.
   * `idempotencyKey` (P10.7): the caller reuses it for retries of the SAME body + etag; the server
   * then replays the first committed outcome instead of writing twice.
   */
  update(
    id: string,
    body: UpdateMovieBody,
    etag: string,
    idempotencyKey?: string,
  ): Observable<VersionedStatusUpdate> {
    const headers: Record<string, string> = { 'If-Match': etag };
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;
    return this.http
      .patch<MovieStatusUpdateResponse>(`/v1/movies/${encodeURIComponent(id)}`, body, {
        observe: 'response',
        headers,
      })
      .pipe(
        map((res) => {
          const update = requireBody(res).data;
          return { update, etag: res.headers.get('ETag') ?? `"${update.version}"` };
        }),
      );
  }

  /** POST /v1/movies/:id/review — idempotent per movie version on the server (same job back). */
  requestReview(id: string): Observable<ReviewRequestResult> {
    return this.http
      .post<ReviewJobResponse>(`/v1/movies/${encodeURIComponent(id)}/review`, null, {
        observe: 'response',
      })
      .pipe(map((res) => ({ job: requireBody(res).data, accepted: res.status === 202 })));
  }

  /** GET /v1/movies/:id/playback (viewer+): a fresh presigned URL each call (`no-store`). */
  getPlayback(id: string): Observable<Playback> {
    return this.http
      .get<PlaybackResponse>(`/v1/movies/${encodeURIComponent(id)}/playback`)
      .pipe(map((body) => body.data));
  }

  /** GET /v1/movies/:id/progress (viewer+): saved position of the signed-in user, or null. */
  getProgress(id: string): Observable<WatchProgress | null> {
    return this.http
      .get<WatchProgressResponse>(`/v1/movies/${encodeURIComponent(id)}/progress`)
      .pipe(map((body) => body.data));
  }

  /**
   * PUT heartbeat (204, also when the server dropped it as stale). `keepalive`: the request
   * survives the page being closed or reloaded (pagehide), like sendBeacon but with PUT.
   */
  putProgress(id: string, update: ProgressUpdate): Observable<void> {
    return this.http
      .put(`/v1/movies/${encodeURIComponent(id)}/progress`, update, { keepalive: true })
      .pipe(map(() => undefined));
  }

  /** Watched to the end: forget the position (204, also when none was saved). */
  deleteProgress(id: string): Observable<void> {
    return this.http
      .delete(`/v1/movies/${encodeURIComponent(id)}/progress`, { keepalive: true })
      .pipe(map(() => undefined));
  }

  getReviewJob(id: string): Observable<ReviewJob> {
    return this.http
      .get<ReviewJobResponse>(`/v1/review-jobs/${encodeURIComponent(id)}`)
      .pipe(map((body) => body.data));
  }
}

function requireBody<T>(res: HttpResponse<T>): T {
  if (res.body === null) {
    throw new ApiError(res.status, CLIENT_ERROR_CODES.unexpected, 'Response without a body');
  }
  return res.body;
}

function toVersionedMovie(res: HttpResponse<MovieResponse>): VersionedMovie {
  const movie = requireBody(res).data;
  // Same origin → the ETag header is readable (no CORS expose list). Fall back to the version,
  // which the server uses as the ETag value (src/modules/movies/etag.ts).
  const etag = res.headers.get('ETag') ?? `"${movie.version}"`;
  return { movie, etag };
}
