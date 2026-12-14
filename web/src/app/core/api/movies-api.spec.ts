import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { apiErrorInterceptor } from './api-error.interceptor';
import type { MovieDetails, ReviewJob } from './api.types';
import { MoviesApi } from './movies-api';

const movie: MovieDetails = {
  id: '6f1c1f9e-0000-4000-8000-000000000001',
  title: 'Arrival',
  description: null,
  release_year: 2016,
  duration_minutes: 116,
  created_at: '2026-11-19T10:00:00.123456Z',
  status: 'draft',
  version: 3,
};

const job: ReviewJob = {
  id: 'job-1',
  movieId: movie.id,
  movieVersion: 3,
  status: 'queued',
  attempts: 0,
  review: null,
  model: null,
  createdAt: '2026-12-12T10:00:00.000001Z',
  startedAt: null,
  finishedAt: null,
};

describe('MoviesApi', () => {
  let api: MoviesApi;
  let backend: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([apiErrorInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    api = TestBed.inject(MoviesApi);
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('lists with only the given query params and keeps the cursor opaque', async () => {
    const page = firstValueFrom(api.list({ limit: 10, cursor: 'abc+/=', sort: 'asc' }));
    const req = backend.expectOne((r) => r.url === '/v1/movies');
    expect(req.request.params.keys().sort()).toEqual(['cursor', 'limit', 'sort']);
    expect(req.request.params.get('cursor')).toBe('abc+/=');
    req.flush({ data: [], hasMore: false, nextCursor: null });
    expect(await page).toEqual({ data: [], hasMore: false, nextCursor: null });

    void firstValueFrom(api.list());
    expect(backend.expectOne('/v1/movies').request.params.keys()).toEqual([]);
  });

  it('returns the movie with its ETag; created_at stays a string', async () => {
    const result = firstValueFrom(api.get(movie.id));
    backend
      .expectOne(`/v1/movies/${movie.id}`)
      .flush({ data: movie }, { headers: { ETag: '"3"' } });
    const { movie: got, etag } = await result;
    expect(etag).toBe('"3"');
    expect(got.created_at).toBe('2026-11-19T10:00:00.123456Z');
  });

  it('gets a playback URL from /v1/movies/:id/playback and returns its data', async () => {
    const playback = {
      url: 'http://localhost:4200/movies-media/samples/sample-720p.mp4?X-Amz-Signature=abc',
      expiresAt: '2026-12-14T10:15:00.000Z',
      expiresInSeconds: 900,
      contentType: 'video/mp4',
    };
    const result = firstValueFrom(api.getPlayback(movie.id));
    const req = backend.expectOne(`/v1/movies/${movie.id}/playback`);
    expect(req.request.method).toBe('GET');
    req.flush({ data: playback });
    expect(await result).toEqual(playback);
  });

  it('sends If-Match on update and returns the new ETag', async () => {
    const result = firstValueFrom(api.update(movie.id, { status: 'published' }, '"3"'));
    const req = backend.expectOne(`/v1/movies/${movie.id}`);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.headers.get('If-Match')).toBe('"3"');
    expect(req.request.body).toEqual({ status: 'published' });
    // The API returns only the changed columns, not the whole movie.
    req.flush(
      { data: { id: movie.id, status: 'published', version: 4 } },
      { headers: { ETag: '"4"' } },
    );
    expect(await result).toEqual({
      update: { id: movie.id, status: 'published', version: 4 },
      etag: '"4"',
    });
  });

  it('surfaces 412 as PRECONDITION_FAILED without retrying', async () => {
    const result = firstValueFrom(api.update(movie.id, { status: 'archived' }, '"2"')).catch(
      (e: unknown) => e,
    );
    backend
      .expectOne(`/v1/movies/${movie.id}`)
      .flush(
        { error: { code: 'PRECONDITION_FAILED', message: 'Movie was modified' } },
        { status: 412, statusText: 'Precondition Failed' },
      );
    expect(await result).toMatchObject({ status: 412, code: 'PRECONDITION_FAILED' });
    backend.expectNone(`/v1/movies/${movie.id}`);
  });

  it('distinguishes 202 (poll) from 200 (already reviewed) on review request', async () => {
    const accepted = firstValueFrom(api.requestReview(movie.id));
    backend
      .expectOne(`/v1/movies/${movie.id}/review`)
      .flush({ data: job }, { status: 202, statusText: 'Accepted' });
    expect(await accepted).toEqual({ job, accepted: true });

    const done = { ...job, status: 'succeeded' as const, review: 'Great.' };
    const existing = firstValueFrom(api.requestReview(movie.id));
    backend.expectOne(`/v1/movies/${movie.id}/review`).flush({ data: done });
    expect(await existing).toEqual({ job: done, accepted: false });
  });

  it('encodes ids in the path', () => {
    void firstValueFrom(api.getReviewJob('a/b'));
    backend.expectOne('/v1/review-jobs/a%2Fb').flush({ data: job });
  });
});
