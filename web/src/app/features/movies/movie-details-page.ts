import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { retry, throwError, timer, type Subscription } from 'rxjs';
import { ApiError } from '../../core/api/api-error';
import type { MovieDetails, MovieStatus } from '../../core/api/api.types';
import { MoviesApi } from '../../core/api/movies-api';
import { AuthStore } from '../../core/auth/auth-store';
import { formatApiDate } from '../../shared/format/date-time';
import { StatusBadge } from '../../shared/ui/status-badge';
import { ReviewPanel } from './review-panel';
import {
  SAVE_RETRY_CONFIG,
  isUncertainSaveError,
  newIdempotencyKey,
  saveRetryDelay,
} from './save-retry';
import { StatusEditor, type StatusConflict } from './status-editor';
import { VideoPlayer } from './video-player';
import { VideoUploader } from './video-uploader';

/** One intended change: retries resend exactly this (same body, If-Match and key). */
interface PendingSave {
  movieId: string;
  status: MovieStatus;
  etag: string;
  key: string;
}

type State =
  | { kind: 'loading' }
  | { kind: 'loaded'; movie: MovieDetails; etag: string }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

@Component({
  selector: 'app-movie-details-page',
  imports: [RouterLink, StatusBadge, StatusEditor, ReviewPanel, VideoPlayer, VideoUploader],
  templateUrl: './movie-details-page.html',
})
export class MovieDetailsPage {
  private readonly api = inject(MoviesApi);
  private readonly auth = inject(AuthStore);
  private readonly retryConfig = inject(SAVE_RETRY_CONFIG);

  /** `:id` route param (router input binding). */
  readonly id = input.required<string>();
  protected readonly state = signal<State>({ kind: 'loading' });
  protected readonly formatDate = formatApiDate;

  /** UX only: the API checks the admin role on PATCH (403 otherwise). */
  protected readonly canEdit = computed(() => this.auth.hasRole('admin'));
  protected readonly saving = signal(false);
  protected readonly conflict = signal<StatusConflict | null>(null);
  protected readonly saveError = signal<string | null>(null);
  protected readonly saved = signal(false);
  /** Set while the outcome of a save is unknown: "Retry" resends it with the same key. */
  protected readonly pendingSave = signal<PendingSave | null>(null);

  private request: Subscription | undefined;

  constructor() {
    // Navigating /movies/a → /movies/b reuses the component: reload and drop the old request.
    effect(() => {
      const id = this.id();
      untracked(() => {
        this.conflict.set(null);
        this.saveError.set(null);
        this.saved.set(false);
        this.load(id);
      });
    });
    inject(DestroyRef).onDestroy(() => this.request?.unsubscribe());
  }

  protected reload(): void {
    this.load(this.id());
  }

  /**
   * PATCH with the ETag of the version the user is looking at. 412 = someone else saved first: no
   * automatic retry (that would silently overwrite their change — the lost update If-Match exists
   * to prevent). Instead the latest version is loaded and the user decides with both in view.
   */
  protected save(status: MovieStatus): void {
    const current = this.state();
    if (current.kind !== 'loaded' || this.saving()) return;
    const pending = this.pendingSave();
    // Same intended change (status + the version it was based on) → same key: a retry of an
    // attempt that may have committed. Anything else is a new change with a new key.
    const attempt =
      pending !== null &&
      pending.movieId === current.movie.id &&
      pending.status === status &&
      pending.etag === current.etag
        ? pending
        : { movieId: current.movie.id, status, etag: current.etag, key: newIdempotencyKey() };
    this.send(attempt);
  }

  /** "Retry" after the automatic retries gave up: the identical request again. */
  protected retrySave(): void {
    const pending = this.pendingSave();
    if (pending !== null && !this.saving()) this.send(pending);
  }

  private send(attempt: PendingSave): void {
    const id = attempt.movieId;
    const { status } = attempt;
    this.pendingSave.set(attempt);
    this.saving.set(true);
    this.saveError.set(null);
    this.saved.set(false);
    // Not cancelled on navigation: an unsubscribed PATCH may still commit on the server. The result
    // is applied only if the page still shows the same movie.
    this.api
      .update(id, { status }, attempt.etag, attempt.key)
      .pipe(
        // P10.7 f: uncertain outcomes are retried with the same key (replay, never a second
        // write); definite answers (412, 404, 403, 4xx) are not.
        retry({
          count: this.retryConfig.retries,
          delay: (error: unknown, n) =>
            isUncertainSaveError(error)
              ? timer(saveRetryDelay(n, error, this.retryConfig))
              : throwError(() => error),
        }),
      )
      .subscribe({
        next: ({ update, etag }) => {
          this.saving.set(false);
          this.pendingSave.set(null);
          const now = this.state();
          if (now.kind !== 'loaded' || now.movie.id !== id) return;
          this.state.set({
            kind: 'loaded',
            movie: { ...now.movie, status: update.status, version: update.version },
            etag,
          });
          this.conflict.set(null);
          this.saved.set(true);
        },
        error: (error: unknown) => {
          this.saving.set(false);
          // Keep the key only while the outcome is unknown (offered as "Retry").
          if (!isUncertainSaveError(error)) this.pendingSave.set(null);
          if (this.id() !== id) return;
          this.handleSaveError(error, status);
        },
      });
  }

  protected discardConflict(): void {
    this.conflict.set(null);
  }

  private handleSaveError(error: unknown, wanted: MovieStatus): void {
    if (!(error instanceof ApiError)) {
      this.saveError.set('Saving failed.');
      return;
    }
    switch (error.code) {
      case 'PRECONDITION_FAILED':
        this.conflict.set({ wanted });
        this.refresh();
        return;
      case 'MOVIE_NOT_FOUND':
        this.state.set({ kind: 'not-found' });
        return;
      case 'FORBIDDEN':
        this.saveError.set('Your role does not allow changing movies.');
        return;
      case 'RESOURCE_LOCKED':
        this.saveError.set(
          `The movie is busy with another change. Retry in ${error.retryAfterSeconds ?? 1} s.`,
        );
        return;
      default:
        // 401 is handled by the interceptor (→ /login). Network/5xx after the automatic retries:
        // the outcome is still unknown, but "Retry" is safe (same Idempotency-Key → applied once).
        this.saveError.set(
          error.status === 0 || error.status >= 500
            ? 'Saving failed: the service is unavailable. Retrying is safe — the change is applied at most once.'
            : error.message,
        );
    }
  }

  private load(id: string): void {
    this.request?.unsubscribe();
    // A full reload shows the real state: an unknown outcome is no longer offered as "Retry".
    this.pendingSave.set(null);
    this.state.set({ kind: 'loading' });
    this.fetch(id, (message) => this.state.set({ kind: 'error', message }));
  }

  /** Reload without hiding the page (conflict flow): the movie stays visible until the new one arrives. */
  private refresh(): void {
    this.request?.unsubscribe();
    this.fetch(this.id(), (message) =>
      this.saveError.set(`Could not load the latest version: ${message}`),
    );
  }

  private fetch(id: string, onError: (message: string) => void): void {
    this.request = this.api.get(id).subscribe({
      next: ({ movie, etag }) => this.state.set({ kind: 'loaded', movie, etag }),
      error: (error: unknown) => {
        // 400 = not a valid movie id (the API validates the format): same as "no such movie" for a user.
        if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
          this.state.set({ kind: 'not-found' });
        } else if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
          onError('the service is unavailable.');
        } else {
          onError(error instanceof Error ? error.message : 'Unknown error');
        }
      },
    });
  }
}
