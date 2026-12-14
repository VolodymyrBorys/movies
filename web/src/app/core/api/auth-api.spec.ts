import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { apiErrorInterceptor } from './api-error.interceptor';
import { AuthApi } from './auth-api';

describe('AuthApi', () => {
  let api: AuthApi;
  let backend: HttpTestingController;
  const user = { id: 'u1', email: 'a@example.test', role: 'viewer' as const };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(withInterceptors([apiErrorInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    api = TestBed.inject(AuthApi);
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('me() returns the user, or null for 200 { user: null } (P13 Q4)', async () => {
    const loggedIn = firstValueFrom(api.me());
    backend.expectOne('/v1/auth/me').flush({ data: { user } });
    expect(await loggedIn).toEqual(user);

    const anonymous = firstValueFrom(api.me());
    backend.expectOne('/v1/auth/me').flush({ data: { user: null } });
    expect(await anonymous).toBeNull();
  });

  it('me() still reads a 401 as anonymous (API pod from before Q4 during a rollout)', async () => {
    const legacy = firstValueFrom(api.me());
    backend
      .expectOne('/v1/auth/me')
      .flush(
        { error: { code: 'UNAUTHENTICATED', message: 'x' } },
        { status: 401, statusText: 'x' },
      );
    expect(await legacy).toBeNull();
  });

  it('me() propagates other failures', async () => {
    const result = firstValueFrom(api.me()).catch((e: unknown) => e);
    backend
      .expectOne('/v1/auth/me')
      .flush(
        { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'x' } },
        { status: 503, statusText: 'x' },
      );
    expect(await result).toMatchObject({ status: 503, code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('login() posts credentials as JSON and never touches cookies itself', async () => {
    const result = firstValueFrom(api.login('a@example.test', 'pw'));
    const req = backend.expectOne('/v1/auth/login');
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ email: 'a@example.test', password: 'pw' });
    expect(req.request.withCredentials).toBe(false);
    req.flush({ data: { user } });
    expect(await result).toEqual(user);
  });

  it('logout() completes on 204', async () => {
    const result = firstValueFrom(api.logout());
    backend.expectOne('/v1/auth/logout').flush(null, { status: 204, statusText: 'No Content' });
    expect(await result).toBeUndefined();
  });
});
