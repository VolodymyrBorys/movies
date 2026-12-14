import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { Playback, SessionUser, WatchProgress } from '../../core/api/api.types';
import { AuthStore } from '../../core/auth/auth-store';
import { flushMe, httpTestingProviders, viewer } from '../../core/auth/test-helpers';
import { MAX_REFRESHES_WITHOUT_PROGRESS } from './playback-lease';
import { VideoPlayer } from './video-player';

const MOVIE_ID = '00000000-0000-4000-8000-000000000001';
const PLAYBACK_URL = `/v1/movies/${MOVIE_ID}/playback`;
const PROGRESS_URL = `/v1/movies/${MOVIE_ID}/progress`;

const playback = (n: number, expiresInSeconds = 900): Playback => ({
  url: `http://localhost:4200/movies-media/samples/sample-720p.mp4?X-Amz-Signature=sig${n}`,
  expiresAt: '2026-12-14T10:15:00.000Z',
  expiresInSeconds,
  contentType: 'video/mp4',
});

describe('VideoPlayer', () => {
  let fixture: ComponentFixture<VideoPlayer>;
  let backend: HttpTestingController;
  let root: HTMLElement;

  /** A signed-in user's saved progress is requested on open: answered with `progress`. */
  async function render(
    user: SessionUser | null,
    progress: WatchProgress | null = null,
  ): Promise<void> {
    const session = TestBed.inject(AuthStore).ensureLoaded();
    flushMe(user);
    await session;
    fixture = TestBed.createComponent(VideoPlayer);
    fixture.componentRef.setInput('movieId', MOVIE_ID);
    await settle();
    if (user !== null) {
      backend
        .expectOne((r) => r.method === 'GET' && r.url === PROGRESS_URL)
        .flush({ data: progress });
      await settle();
    }
    root = fixture.nativeElement as HTMLElement;
  }

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const video = () => root.querySelector('video');
  const buttonNamed = (name: string) =>
    [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === name) ?? null;

  /** jsdom has no media pipeline: play() is replaced, events are dispatched by hand. */
  function stubMedia(
    el: HTMLVideoElement,
    position: number,
    duration = Number.NaN,
  ): { play: ReturnType<typeof vi.fn> } {
    const play = vi.fn(() => Promise.resolve());
    Object.defineProperty(el, 'play', { configurable: true, value: play });
    Object.defineProperty(el, 'currentTime', {
      configurable: true,
      writable: true,
      value: position,
    });
    Object.defineProperty(el, 'duration', { configurable: true, value: duration });
    return { play };
  }

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), ...httpTestingProviders()] });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('asks an anonymous user to log in and requests no URL', async () => {
    await render(null);
    expect(root.querySelector('a')?.textContent).toContain('Log in');
    expect(buttonNamed('Watch')).toBeNull();
    backend.expectNone(PLAYBACK_URL);
  });

  it('requests a URL only on "Watch", then plays it from the returned (same-origin) URL', async () => {
    await render(viewer);
    backend.expectNone(PLAYBACK_URL);

    buttonNamed('Watch')?.click();
    await settle();
    expect(root.textContent).toContain('Loading video');
    backend.expectOne(PLAYBACK_URL).flush({ data: playback(1) });
    await settle();

    const el = video();
    expect(el?.getAttribute('src') ?? el?.src).toContain('sig1');
    const { play } = stubMedia(el!, 0);
    el?.dispatchEvent(new Event('loadedmetadata'));
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('refreshes an expired URL on a media error and resumes at the same position', async () => {
    await render(viewer);
    buttonNamed('Watch')?.click();
    await settle();
    // 5 s TTL = already inside the expiry margin: the next error counts as expiry.
    backend.expectOne(PLAYBACK_URL).flush({ data: playback(1, 5) });
    await settle();

    const el = video()!;
    el.dispatchEvent(new Event('play'));
    stubMedia(el, 123.5);
    el.dispatchEvent(new Event('error'));
    await settle();

    backend.expectOne(PLAYBACK_URL).flush({ data: playback(2) });
    await settle();
    const same = video()!;
    expect(same).toBe(el); // the element stays: no flash, no lost controls
    expect(same.src).toContain('sig2');

    const { play } = stubMedia(same, 0);
    same.dispatchEvent(new Event('loadedmetadata'));
    expect(same.currentTime).toBe(123.5);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('does not refresh when the URL is still valid: shows the error and a manual Retry', async () => {
    await render(viewer);
    buttonNamed('Watch')?.click();
    await settle();
    backend.expectOne(PLAYBACK_URL).flush({ data: playback(1) });
    await settle();

    const el = video()!;
    stubMedia(el, 42);
    el.dispatchEvent(new Event('error'));
    await settle();
    backend.expectNone(PLAYBACK_URL);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Playback failed');

    buttonNamed('Retry')?.click();
    await settle();
    backend.expectOne(PLAYBACK_URL).flush({ data: playback(2) });
    await settle();
    const { play } = stubMedia(el, 0);
    el.dispatchEvent(new Event('loadedmetadata'));
    expect(el.currentTime).toBe(42);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('stops after repeated refreshes that never load (no refresh loop)', async () => {
    await render(viewer);
    buttonNamed('Watch')?.click();
    await settle();
    backend.expectOne(PLAYBACK_URL).flush({ data: playback(0, 5) });
    await settle();

    const el = video()!;
    stubMedia(el, 0);
    for (let n = 1; n <= MAX_REFRESHES_WITHOUT_PROGRESS; n++) {
      el.dispatchEvent(new Event('error'));
      await settle();
      // Every new URL is also "expired" and never delivers data (e.g. wrong secret on the API).
      backend.expectOne(PLAYBACK_URL).flush({ data: playback(n, 5) });
      await settle();
    }
    el.dispatchEvent(new Event('error'));
    await settle();
    backend.expectNone(PLAYBACK_URL);
    expect(root.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('explains 503 MEDIA_NOT_CONFIGURED', async () => {
    await render(viewer);
    buttonNamed('Watch')?.click();
    await settle();
    backend
      .expectOne(PLAYBACK_URL)
      .flush(
        { error: { code: 'MEDIA_NOT_CONFIGURED', message: 'Video playback is not configured' } },
        { status: 503, statusText: 'Service Unavailable' },
      );
    await settle();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('not configured');
    expect(video()).toBeNull();
  });

  describe('watch progress (V1.6)', () => {
    const saved = (positionSeconds: number): WatchProgress => ({
      positionSeconds,
      durationSeconds: 600,
      updatedAt: '2026-12-14T10:00:00.000001Z',
    });

    /** Watch → URL → metadata loaded (the reporter is armed from here). */
    async function startWatching(label: string, position = 0): Promise<HTMLVideoElement> {
      buttonNamed(label)?.click();
      await settle();
      backend.expectOne(PLAYBACK_URL).flush({ data: playback(1) });
      await settle();
      const el = video()!;
      stubMedia(el, position, 600);
      el.dispatchEvent(new Event('loadedmetadata'));
      return el;
    }

    it('offers "Continue from 4:32" and resumes there', async () => {
      await render(viewer, saved(272.4));
      expect(buttonNamed('Watch')).toBeNull();

      const el = await startWatching('Continue from 4:32');

      expect(el.currentTime).toBe(272.4);
    });

    it('"Start over" plays from 0', async () => {
      await render(viewer, saved(272.4));

      const el = await startWatching('Start over');

      expect(el.currentTime).toBe(0);
    });

    it.each([
      ['nothing saved', null],
      ['under 5 s', saved(3)],
      ['within 15 s of the end', saved(590)],
    ])('plain "Watch" when %s', async (_case, progress) => {
      await render(viewer, progress);
      expect(buttonNamed('Watch')).not.toBeNull();
      expect(root.textContent).not.toContain('Continue');
    });

    it('sends a keepalive PUT on pause with a growing seq in one session', async () => {
      await render(viewer);
      const el = await startWatching('Watch');

      el.currentTime = 42;
      el.dispatchEvent(new Event('pause'));
      const first = backend.expectOne((r) => r.method === 'PUT' && r.url === PROGRESS_URL);
      expect(first.request.keepalive).toBe(true);
      expect(first.request.body).toMatchObject({
        positionSeconds: 42,
        durationSeconds: 600,
        seq: 0,
      });
      first.flush(null, { status: 204, statusText: 'No Content' });

      el.currentTime = 100;
      el.dispatchEvent(new Event('seeked'));
      const second = backend.expectOne((r) => r.method === 'PUT' && r.url === PROGRESS_URL);
      expect(second.request.body).toMatchObject({
        positionSeconds: 100,
        seq: 1,
        sessionId: first.request.body.sessionId,
      });
      second.flush(null, { status: 204, statusText: 'No Content' });

      // Same position again: nothing new to report.
      el.dispatchEvent(new Event('pause'));
      backend.expectNone((r) => r.method === 'PUT');
    });

    it('never reports before the start position is applied (would overwrite with 0)', async () => {
      await render(viewer, saved(272.4));
      buttonNamed('Continue from 4:32')?.click();
      await settle();
      backend.expectOne(PLAYBACK_URL).flush({ data: playback(1) });
      await settle();
      const el = video()!;
      stubMedia(el, 0, 600);

      el.dispatchEvent(new Event('pause'));
      window.dispatchEvent(new Event('pagehide'));

      backend.expectNone((r) => r.method === 'PUT');
    });

    it('sends the position when the page is left (pagehide)', async () => {
      await render(viewer);
      const el = await startWatching('Watch');
      el.currentTime = 77;

      window.dispatchEvent(new Event('pagehide'));

      const req = backend.expectOne((r) => r.method === 'PUT' && r.url === PROGRESS_URL);
      expect(req.request.body).toMatchObject({ positionSeconds: 77 });
      req.flush(null, { status: 204, statusText: 'No Content' });
    });

    it('a failed heartbeat is ignored: no error shown, playback untouched', async () => {
      await render(viewer);
      const el = await startWatching('Watch');
      el.currentTime = 50;
      el.dispatchEvent(new Event('pause'));

      backend
        .expectOne((r) => r.method === 'PUT')
        .flush(null, { status: 503, statusText: 'Service Unavailable' });
      await settle();

      expect(root.querySelector('[role="alert"]')).toBeNull();
      expect(video()).toBe(el);
    });

    it('deletes the saved position when the video ends', async () => {
      await render(viewer, saved(272.4));
      const el = await startWatching('Continue from 4:32');

      el.dispatchEvent(new Event('ended'));

      const req = backend.expectOne((r) => r.method === 'DELETE' && r.url === PROGRESS_URL);
      expect(req.request.keepalive).toBe(true);
      req.flush(null, { status: 204, statusText: 'No Content' });
    });
  });
});
