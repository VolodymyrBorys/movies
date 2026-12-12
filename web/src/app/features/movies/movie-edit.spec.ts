import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import type { MovieDetails, SessionUser } from '../../core/api/api.types';
import { AuthStore } from '../../core/auth/auth-store';
import { admin, flushMe, httpTestingProviders, viewer } from '../../core/auth/test-helpers';
import { MovieDetailsPage } from './movie-details-page';

const movie: MovieDetails = {
  id: '00000000-0000-4000-8000-000000000001',
  title: 'Arrival',
  description: null,
  release_year: 2016,
  duration_minutes: 116,
  created_at: '2026-11-19T10:00:00.123456Z',
  status: 'draft',
  version: 3,
};
const url = `/v1/movies/${movie.id}`;

describe('MovieDetailsPage — admin status edit (If-Match / 412)', () => {
  let harness: RouterTestingHarness;
  let backend: HttpTestingController;
  let root: HTMLElement;

  async function settle(): Promise<void> {
    await harness.fixture.whenStable();
    harness.detectChanges();
  }

  async function open(user: SessionUser | null, loaded: MovieDetails = movie): Promise<void> {
    const session = TestBed.inject(AuthStore).ensureLoaded();
    flushMe(user);
    await session;
    harness = await RouterTestingHarness.create();
    await harness.navigateByUrl(`/movies/${loaded.id}`);
    backend
      .expectOne((r) => r.method === 'GET' && r.url === `/v1/movies/${loaded.id}`)
      .flush({ data: loaded }, { headers: { ETag: `"${loaded.version}"` } });
    await settle();
    root = harness.routeNativeElement ?? document.createElement('div');
  }

  const radio = (status: string) => root.querySelector<HTMLInputElement>(`input[value=${status}]`);
  const saveButton = () =>
    root.querySelector<HTMLButtonElement>('app-status-editor button[type=submit]');
  const choose = (status: string) => {
    const input = radio(status);
    if (!input) throw new Error(`radio ${status} missing`);
    input.checked = true;
    input.dispatchEvent(new Event('change'));
    harness.detectChanges();
  };
  const clickSave = () => {
    root.querySelector('app-status-editor form')?.dispatchEvent(new Event('submit'));
  };
  const expectPatch = (ifMatch: string, status: string): TestRequest => {
    const req = backend.expectOne((r) => r.method === 'PATCH' && r.url === url);
    expect(req.request.headers.get('If-Match')).toBe(ifMatch);
    expect(req.request.body).toEqual({ status });
    return req;
  };
  const badge = () => root.querySelector('article app-status-badge')?.textContent?.trim();

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          [{ path: 'movies/:id', component: MovieDetailsPage }],
          withComponentInputBinding(),
        ),
        ...httpTestingProviders(),
      ],
    });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it.each([
    ['viewer', viewer],
    ['anonymous', null],
  ])('shows no editor to %s', async (_name, user) => {
    await open(user);
    expect(root.querySelector('app-status-editor')).toBeNull();
  });

  it('keeps Save disabled while the status is unchanged (no no-op writes)', async () => {
    await open(admin);
    expect(radio('draft')?.checked).toBe(true);
    expect(saveButton()?.disabled).toBe(true);
    choose('published');
    expect(saveButton()?.disabled).toBe(false);
    choose('draft');
    expect(saveButton()?.disabled).toBe(true);
  });

  it('saves with If-Match and uses the new ETag for the next save', async () => {
    await open(admin);
    choose('published');
    clickSave();
    expectPatch('"3"', 'published').flush(
      { data: { id: movie.id, status: 'published', version: 4 } },
      { headers: { ETag: '"4"' } },
    );
    await settle();
    expect(badge()).toBe('published');
    expect(root.textContent).toContain('Saved — version 4.');
    // The rest of the movie survives the partial PATCH response.
    expect(root.querySelector('h1')?.textContent).toContain('Arrival');

    choose('archived');
    clickSave();
    expectPatch('"4"', 'archived').flush(
      { data: { id: movie.id, status: 'archived', version: 5 } },
      { headers: { ETag: '"5"' } },
    );
    await settle();
    expect(badge()).toBe('archived');
  });

  it('on 412 loads the latest version, explains the conflict and never retries by itself', async () => {
    await open(admin);
    choose('published');
    clickSave();
    expectPatch('"3"', 'published').flush(
      { error: { code: 'PRECONDITION_FAILED', message: 'Movie was modified' } },
      { status: 412, statusText: 'Precondition Failed' },
    );
    // The page fetches the latest version (someone archived it meanwhile) ...
    backend
      .expectOne((r) => r.method === 'GET' && r.url === url)
      .flush({ data: { ...movie, status: 'archived', version: 4 } }, { headers: { ETag: '"4"' } });
    await settle();
    // ... and does NOT send the PATCH again on its own.
    backend.expectNone((r) => r.method === 'PATCH');

    const alert = root.querySelector('app-status-editor [role=alert]')?.textContent ?? '';
    expect(alert).toContain('It is now archived (version 4)');
    expect(alert).toContain('Your change to published was not saved');
    expect(badge()).toBe('archived');
    expect(radio('published')?.checked).toBe(true);

    // The user decides: save again → If-Match of the version they now see.
    clickSave();
    expectPatch('"4"', 'published').flush(
      { data: { id: movie.id, status: 'published', version: 5 } },
      { headers: { ETag: '"5"' } },
    );
    await settle();
    expect(root.querySelector('app-status-editor [role=alert]')).toBeNull();
    expect(badge()).toBe('published');
  });

  it('discarding a conflict returns the selection to the current status', async () => {
    await open(admin);
    choose('published');
    clickSave();
    expectPatch('"3"', 'published').flush(
      { error: { code: 'PRECONDITION_FAILED', message: 'x' } },
      { status: 412, statusText: 'x' },
    );
    backend
      .expectOne((r) => r.method === 'GET' && r.url === url)
      .flush({ data: { ...movie, version: 4 } }, { headers: { ETag: '"4"' } });
    await settle();

    [...root.querySelectorAll('button')].find((b) => b.textContent?.includes('Discard'))?.click();
    harness.detectChanges();
    expect(root.querySelector('app-status-editor [role=alert]')).toBeNull();
    expect(radio('draft')?.checked).toBe(true);
  });

  it.each([
    [403, 'FORBIDDEN', {}, 'does not allow changing movies'],
    [503, 'RESOURCE_LOCKED', { 'Retry-After': '2' }, 'Try again in 2 s'],
    [503, 'DEPENDENCY_UNAVAILABLE', {}, 'Reload to see whether the change was applied'],
  ])('explains a %i %s', async (status, code, headers, text) => {
    await open(admin);
    choose('published');
    clickSave();
    expectPatch('"3"', 'published').flush(
      { error: { code, message: 'x' } },
      { status, statusText: 'x', headers },
    );
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain(text);
    expect(badge()).toBe('draft');
  });

  it('ignores a save result that arrives after navigating to another movie', async () => {
    await open(admin);
    choose('published');
    clickSave();
    const patch = expectPatch('"3"', 'published');

    const other = {
      ...movie,
      id: '00000000-0000-4000-8000-000000000002',
      title: 'Dune',
      version: 9,
    };
    await harness.navigateByUrl(`/movies/${other.id}`);
    backend
      .expectOne(`/v1/movies/${other.id}`)
      .flush({ data: other }, { headers: { ETag: '"9"' } });
    await settle();

    expect(patch.cancelled).toBe(false); // a write in flight is not cancelled client-side
    patch.flush(
      { data: { id: movie.id, status: 'published', version: 4 } },
      { headers: { ETag: '"4"' } },
    );
    await settle();
    root = harness.routeNativeElement ?? root;
    expect(root.querySelector('h1')?.textContent).toContain('Dune');
    expect(root.textContent).toContain('9');
    expect(root.textContent).not.toContain('Saved');
  });
});
