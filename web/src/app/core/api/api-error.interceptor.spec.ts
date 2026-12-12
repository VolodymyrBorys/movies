import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthStore } from '../auth/auth-store';
import { ApiError } from './api-error';
import { apiErrorInterceptor } from './api-error.interceptor';

describe('apiErrorInterceptor', () => {
  let http: HttpClient;
  let backend: HttpTestingController;
  let navigate: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([apiErrorInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpClient);
    backend = TestBed.inject(HttpTestingController);
    navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  });

  afterEach(() => backend.verify());

  function failWith(
    url: string,
    status: number,
    body: object | string,
    method = 'GET',
  ): Promise<unknown> {
    const result = firstValueFrom(http.request(method, url)).catch((error: unknown) => error);
    backend.expectOne(url).flush(body, { status, statusText: 'x' });
    return result;
  }

  it('turns an API failure into ApiError', async () => {
    const error = await failWith('/v1/movies/1', 404, {
      error: { code: 'MOVIE_NOT_FOUND', message: 'Movie not found' },
    });
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: 'MOVIE_NOT_FOUND' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('redirects to /login on 401 from a protected endpoint', async () => {
    const error = await failWith(
      '/v1/movies/1/review',
      401,
      { error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } },
      'POST',
    );
    expect(error).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
    expect(navigate).toHaveBeenCalledWith(['/login'], { queryParams: { returnUrl: '/' } });
    expect(TestBed.inject(AuthStore).resolved()).toBe(true);
    expect(TestBed.inject(AuthStore).isLoggedIn()).toBe(false);
  });

  it.each(['/v1/auth/me', '/v1/auth/login'])('does not redirect on 401 from %s', async (url) => {
    await failWith(url, 401, { error: { code: 'INVALID_CREDENTIALS', message: 'x' } });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not redirect on 403 (logged in, wrong role)', async () => {
    const error = await failWith(
      '/v1/movies/1',
      403,
      {
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
      },
      'PATCH',
    );
    expect(error).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not retry a 429 and exposes Retry-After', async () => {
    const result = firstValueFrom(http.post('/v1/rag/answer', {})).catch((e: unknown) => e);
    backend
      .expectOne('/v1/rag/answer')
      .flush(
        { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
        { status: 429, statusText: 'x', headers: { 'Retry-After': '2' } },
      );
    expect(await result).toMatchObject({ status: 429, retryAfterSeconds: 2 });
    backend.expectNone('/v1/rag/answer');
  });

  it('leaves non-API requests untouched', async () => {
    const result = firstValueFrom(http.get('/assets/x.json')).catch((e: unknown) => e);
    backend.expectOne('/assets/x.json').flush('nope', { status: 404, statusText: 'x' });
    expect(await result).not.toBeInstanceOf(ApiError);
  });
});
