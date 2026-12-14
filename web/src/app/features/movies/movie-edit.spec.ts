import { Component, input } from '@angular/core';
import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import type { MovieDetails, SessionUser } from '../../core/api/api.types';
import { AuthStore } from '../../core/auth/auth-store';
import { admin, flushMe, httpTestingProviders, viewer } from '../../core/auth/test-helpers';
import { MovieDetailsPage } from './movie-details-page';
import { VideoPlayer } from './video-player';
import { SAVE_RETRY_CONFIG, type SaveRetryConfig } from './save-retry';

/**
 * The page's own behaviour only: the player (and its GET …/progress for a signed-in user) has its
 * own spec (video-player.spec.ts).
 */
@Component({ selector: 'app-video-player', template: '' })
class VideoPlayerStub {
  readonly movieId = input.required<string>();
}

// Real timers with tiny delays (fake timers stall zoneless `whenStable`). Most tests run without
// automatic retries; the P10.7 f describe turns them on.
let retryConfig: SaveRetryConfig = { retries: 0, baseDelayMs: 1, maxDelayMs: 5 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
        { provide: SAVE_RETRY_CONFIG, useFactory: () => retryConfig },
      ],
    });
    TestBed.overrideComponent(MovieDetailsPage, {
      remove: { imports: [VideoPlayer] },
      add: { imports: [VideoPlayerStub] },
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
    [503, 'RESOURCE_LOCKED', { 'Retry-After': '2' }, 'Retry in 2 s'],
    [503, 'DEPENDENCY_UNAVAILABLE', {}, 'Retrying is safe'],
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

  describe('Idempotency-Key and safe retries (P10.7 f)', () => {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const keyOf = (req: TestRequest) => req.request.headers.get('Idempotency-Key');
    const retryButton = () =>
      [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry');
    const unavailable = (req: TestRequest) =>
      req.flush(
        { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'x' } },
        { status: 503, statusText: 'x' },
      );
    const saved = (req: TestRequest, version: number, replayed = false) =>
      req.flush(
        { data: { id: movie.id, status: 'published', version } },
        {
          headers: replayed
            ? { ETag: `"${version}"`, 'Idempotent-Replayed': 'true' }
            : { ETag: `"${version}"` },
        },
      );

    /** Waits (real time) for the next PATCH: automatic retries are timer-driven. */
    async function nextPatch(): Promise<TestRequest> {
      for (let i = 0; i < 200; i++) {
        const [req] = backend.match((r) => r.method === 'PATCH' && r.url === url);
        if (req) return req;
        await sleep(2);
      }
      throw new Error('no PATCH');
    }

    beforeEach(() => {
      retryConfig = { retries: 2, baseDelayMs: 1, maxDelayMs: 5 };
    });
    afterEach(() => {
      retryConfig = { retries: 0, baseDelayMs: 1, maxDelayMs: 5 };
    });

    it('sends a key with every PATCH; a new change gets a new key', async () => {
      await open(admin);
      choose('published');
      clickSave();
      const first = expectPatch('"3"', 'published');
      expect(keyOf(first)).toMatch(UUID);
      saved(first, 4);
      await settle();

      choose('archived');
      clickSave();
      const second = expectPatch('"4"', 'archived');
      expect(keyOf(second)).toMatch(UUID);
      expect(keyOf(second)).not.toBe(keyOf(first));
      second.flush(
        { data: { id: movie.id, status: 'archived', version: 5 } },
        { headers: { ETag: '"5"' } },
      );
      await settle();
    });

    it('retries an uncertain failure with the identical request and applies the replayed result', async () => {
      await open(admin);
      choose('published');
      clickSave();
      const first = expectPatch('"3"', 'published');
      unavailable(first);

      const retried = await nextPatch();
      expect(keyOf(retried)).toBe(keyOf(first));
      expect(retried.request.headers.get('If-Match')).toBe('"3"');
      expect(retried.request.body).toEqual({ status: 'published' });
      // The first attempt had committed: the server replays it (no 412 for our own change).
      saved(retried, 4, true);
      await settle();

      expect(badge()).toBe('published');
      expect(root.textContent).toContain('Saved — version 4.');
      expect(root.querySelector('[role=alert]')).toBeNull();
    });

    it('after the automatic retries gives up, Retry resends the same request with the same key', async () => {
      await open(admin);
      choose('published');
      clickSave();
      const first = expectPatch('"3"', 'published');
      first.error(new ProgressEvent('error')); // network failure: status 0
      unavailable(await nextPatch());
      unavailable(await nextPatch());
      await settle();

      expect(root.querySelector('[role=alert]')?.textContent).toContain('Retrying is safe');
      retryButton()?.click();
      const manual = await nextPatch();
      expect(keyOf(manual)).toBe(keyOf(first));
      expect(manual.request.headers.get('If-Match')).toBe('"3"');
      saved(manual, 4, true);
      await settle();
      expect(badge()).toBe('published');
      expect(retryButton()).toBeUndefined();
    });

    it('Save of the same change after an uncertain failure reuses the key', async () => {
      retryConfig = { retries: 0, baseDelayMs: 1, maxDelayMs: 5 };
      await open(admin);
      choose('published');
      clickSave();
      const first = expectPatch('"3"', 'published');
      unavailable(first);
      await settle();

      clickSave();
      const again = expectPatch('"3"', 'published');
      expect(keyOf(again)).toBe(keyOf(first));
      saved(again, 4);
      await settle();
    });

    it('never retries a definite answer (412) and uses a new key for the next attempt', async () => {
      await open(admin);
      choose('published');
      clickSave();
      const first = expectPatch('"3"', 'published');
      first.flush(
        { error: { code: 'PRECONDITION_FAILED', message: 'x' } },
        { status: 412, statusText: 'x' },
      );
      backend
        .expectOne((r) => r.method === 'GET' && r.url === url)
        .flush({ data: { ...movie, version: 4 } }, { headers: { ETag: '"4"' } });
      await settle();
      await sleep(20);
      backend.expectNone((r) => r.method === 'PATCH');
      expect(retryButton()).toBeUndefined();

      clickSave();
      const next = expectPatch('"4"', 'published');
      expect(keyOf(next)).not.toBe(keyOf(first));
      saved(next, 5);
      await settle();
    });
  });
});
