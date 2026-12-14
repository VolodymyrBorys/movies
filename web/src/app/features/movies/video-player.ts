import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import type { Subscription } from 'rxjs';
import { ApiError } from '../../core/api/api-error';
import { MoviesApi } from '../../core/api/movies-api';
import { AuthStore } from '../../core/auth/auth-store';
import { leaseFromPlayback, onPlaybackError, type PlaybackLease } from './playback-lease';
import { ProgressReporter, formatPlaybackTime, resumePosition } from './watch-progress';

/** `MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED` (spec value; the global is missing in jsdom). */
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

type PlayerState =
  { kind: 'idle' } | { kind: 'loading' } | { kind: 'ready' } | { kind: 'error'; message: string };

/** Where to continue after a new URL is loaded. */
interface Resume {
  time: number;
  play: boolean;
}

/**
 * V1 video playback. The API only signs a URL (GET /v1/movies/:id/playback); the browser then
 * fetches the bytes itself with Range requests from `/movies-media/…` on this origin (dev proxy /
 * Envoy → object storage). The URL expires (V1-c, 15 min): when the element fails after that, a new
 * URL is fetched and playback continues at the same position.
 *
 * V1.6: the position is saved on the server (heartbeats, `ProgressReporter`); on open the player
 * offers "Continue from m:ss". Heartbeat failures are ignored: playback never depends on them.
 */
@Component({
  selector: 'app-video-player',
  imports: [RouterLink],
  templateUrl: './video-player.html',
})
export class VideoPlayer {
  private readonly api = inject(MoviesApi);
  protected readonly auth = inject(AuthStore);
  protected readonly router = inject(Router);

  readonly movieId = input.required<string>();

  protected readonly state = signal<PlayerState>({ kind: 'idle' });
  /** The current URL; kept during a refresh so the element (and its position) stays on screen. */
  protected readonly lease = signal<PlaybackLease | null>(null);
  protected readonly canWatch = computed(() => this.auth.hasRole('viewer'));
  /** Saved position to offer ("Continue from …"), null = start from the beginning. */
  protected readonly resumeAt = signal<number | null>(null);
  protected readonly formatTime = formatPlaybackTime;
  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');

  private request: Subscription | undefined;
  private resume: Resume | null = null;
  /** The user's intent from play/pause events: an error mid-playback should resume playing. */
  private intendsToPlay = false;
  private refreshesWithoutProgress = 0;
  private progressRequest: Subscription | undefined;
  /** One per opened player (a new session takes over on the server); null before "Watch". */
  private reporter: ProgressReporter | null = null;

  constructor() {
    // Another movie in the same component instance: drop the old URL and any pending request.
    effect(() => {
      const id = this.movieId();
      const signedIn = this.canWatch();
      untracked(() => {
        this.reset();
        if (signedIn) this.loadProgress(id);
      });
    });

    // Leaving: the page is hidden (tab switch, mobile background) or unloaded (reload, close).
    // `pagehide` is the reliable unload event (beforeunload is not fired on mobile); the request
    // is sent with keepalive so it outlives the page.
    const onHidden = () => {
      if (document.visibilityState === 'hidden') this.flushProgress();
    };
    const onPageHide = () => this.flushProgress();
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageHide);

    inject(DestroyRef).onDestroy(() => {
      // In-app navigation away from the movie: save where the user stopped.
      this.flushProgress();
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageHide);
      this.request?.unsubscribe();
      this.progressRequest?.unsubscribe();
    });
  }

  /** "Watch" / "Continue from …" (`fromStart` = "Start over"). */
  protected watch(fromStart = false): void {
    const id = this.movieId();
    this.reporter = new ProgressReporter(
      (update) => this.api.putProgress(id, update).subscribe({ error: () => undefined }),
      globalThis.crypto.randomUUID(),
    );
    this.resume = { time: fromStart ? 0 : (this.resumeAt() ?? 0), play: true };
    this.refreshesWithoutProgress = 0;
    this.fetchUrl();
  }

  protected onTimeUpdate(el: HTMLVideoElement): void {
    if (!el.paused) this.reporter?.tick(el.currentTime, el.duration, Date.now());
  }

  /** pause / seeked: report the new position at once. */
  protected onPositionSettled(el: HTMLVideoElement): void {
    this.reporter?.flush(el.currentTime, el.duration, Date.now());
  }

  /** Watched to the end: nothing to resume next time. */
  protected onEnded(): void {
    this.reporter?.disarm();
    this.resumeAt.set(null);
    this.api.deleteProgress(this.movieId()).subscribe({ error: () => undefined });
  }

  /** Manual retry after a failure: a new URL, same position. */
  protected retry(): void {
    const el = this.video()?.nativeElement;
    this.resume = { time: el?.currentTime ?? 0, play: true };
    this.reporter?.disarm();
    this.refreshesWithoutProgress = 0;
    this.fetchUrl();
  }

  protected onPlay(): void {
    this.intendsToPlay = true;
  }

  protected onPause(el: HTMLVideoElement): void {
    this.intendsToPlay = false;
    this.onPositionSettled(el);
  }

  /** Bytes arrived from the current URL: it works, the refresh budget starts over. */
  protected onLoadedData(): void {
    this.refreshesWithoutProgress = 0;
  }

  protected onLoadedMetadata(el: HTMLVideoElement): void {
    const resume = this.resume;
    this.resume = null;
    if (resume === null) return;
    if (resume.time > 0) el.currentTime = resume.time;
    // From here currentTime is the real position: heartbeats may overwrite the saved one.
    this.reporter?.arm();
    // Autoplay may be refused (browser policy): the controls stay usable, nothing else to do.
    if (resume.play) el.play()?.catch(() => undefined);
  }

  protected onVideoError(el: HTMLVideoElement): void {
    const lease = this.lease();
    if (lease === null || this.state().kind === 'loading') return;
    if (onPlaybackError(lease, Date.now(), this.refreshesWithoutProgress) === 'refresh') {
      this.refreshesWithoutProgress += 1;
      this.resume = { time: el.currentTime, play: this.intendsToPlay };
      // The new source starts at 0 until the resume seek: don't report that as progress.
      this.reporter?.disarm();
      this.fetchUrl();
      return;
    }
    this.state.set({
      kind: 'error',
      message:
        el.error?.code === MEDIA_ERR_SRC_NOT_SUPPORTED
          ? 'The video could not be loaded.'
          : 'Playback failed: the video stream was interrupted.',
    });
  }

  private fetchUrl(): void {
    this.request?.unsubscribe();
    const id = this.movieId();
    this.state.set({ kind: 'loading' });
    this.request = this.api.getPlayback(id).subscribe({
      next: (playback) => {
        // A new URL → Angular sets `src` → the element reloads → loadedmetadata → resume.
        this.lease.set(leaseFromPlayback(playback, Date.now()));
        this.state.set({ kind: 'ready' });
      },
      error: (error: unknown) => this.state.set({ kind: 'error', message: describeError(error) }),
    });
  }

  private flushProgress(): void {
    const el = this.video()?.nativeElement;
    if (el !== undefined) this.reporter?.flush(el.currentTime, el.duration, Date.now());
  }

  /** Saved position for the "Continue from …" offer. A failure only means no offer. */
  private loadProgress(id: string): void {
    this.progressRequest = this.api.getProgress(id).subscribe({
      next: (progress) => this.resumeAt.set(resumePosition(progress)),
      error: () => this.resumeAt.set(null),
    });
  }

  private reset(): void {
    this.flushProgress();
    this.request?.unsubscribe();
    this.progressRequest?.unsubscribe();
    this.reporter = null;
    this.resumeAt.set(null);
    this.lease.set(null);
    this.resume = null;
    this.intendsToPlay = false;
    this.refreshesWithoutProgress = 0;
    this.state.set({ kind: 'idle' });
  }
}

function describeError(error: unknown): string {
  if (!(error instanceof ApiError)) return 'The video could not be loaded.';
  switch (error.code) {
    case 'MEDIA_NOT_CONFIGURED':
      return 'Video playback is not configured on the server.';
    case 'MOVIE_NOT_FOUND':
      return 'This movie no longer exists.';
    default:
      // 401 is handled by the interceptor (→ /login).
      return error.status === 0 || error.status >= 500
        ? 'The service is unavailable. Try again.'
        : error.message;
  }
}
