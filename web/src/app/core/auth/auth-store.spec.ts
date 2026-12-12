import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthStore } from './auth-store';
import { admin, flushMe, httpTestingProviders, viewer } from './test-helpers';

describe('AuthStore', () => {
  let store: AuthStore;
  let backend: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), ...httpTestingProviders()] });
    store = TestBed.inject(AuthStore);
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('starts unresolved and shares one /me request between callers', async () => {
    expect(store.resolved()).toBe(false);
    const a = store.ensureLoaded();
    const b = store.ensureLoaded();
    flushMe(viewer); // expectOne: a second request would fail here
    await Promise.all([a, b]);
    expect(store.user()).toEqual(viewer);
    await store.ensureLoaded();
    backend.expectNone('/v1/auth/me');
  });

  it('treats 401 as anonymous without an error', async () => {
    const loaded = store.ensureLoaded();
    flushMe(null);
    await loaded;
    expect(store.resolved()).toBe(true);
    expect(store.isLoggedIn()).toBe(false);
    expect(store.loadError()).toBeNull();
  });

  it('treats an unavailable API as anonymous but reports it', async () => {
    const loaded = store.ensureLoaded();
    backend
      .expectOne('/v1/auth/me')
      .flush(
        { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Database unavailable' } },
        { status: 503, statusText: 'x' },
      );
    await loaded;
    expect(store.isLoggedIn()).toBe(false);
    expect(store.loadError()).toBe('Database unavailable');
  });

  it('ranks roles like the server: admin satisfies viewer, not the other way round', async () => {
    const loaded = store.ensureLoaded();
    flushMe(viewer);
    await loaded;
    expect(store.hasRole('viewer')).toBe(true);
    expect(store.hasRole('admin')).toBe(false);

    store.markSessionLost();
    expect(store.hasRole('viewer')).toBe(false);

    const login = store.login(admin.email, 'pw');
    backend.expectOne('/v1/auth/login').flush({ data: { user: admin } });
    await login;
    expect(store.hasRole('viewer')).toBe(true);
    expect(store.hasRole('admin')).toBe(true);
  });

  it('keeps the user when logout fails, clears it after 204', async () => {
    const login = store.login(viewer.email, 'pw');
    backend.expectOne('/v1/auth/login').flush({ data: { user: viewer } });
    await login;

    const failed = store.logout().catch((e: unknown) => e);
    backend.expectOne('/v1/auth/logout').flush(null, { status: 0, statusText: '' });
    await failed;
    expect(store.user()).toEqual(viewer);

    const ok = store.logout();
    backend.expectOne('/v1/auth/logout').flush(null, { status: 204, statusText: 'No Content' });
    await ok;
    expect(store.user()).toBeNull();
  });
});
