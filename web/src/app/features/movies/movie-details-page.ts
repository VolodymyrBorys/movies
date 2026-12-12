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
import type { Subscription } from 'rxjs';
import { ApiError } from '../../core/api/api-error';
import type { MovieDetails, MovieStatus } from '../../core/api/api.types';
import { MoviesApi } from '../../core/api/movies-api';
import { AuthStore } from '../../core/auth/auth-store';
import { formatApiDate } from '../../shared/format/date-time';
import { StatusBadge } from '../../shared/ui/status-badge';
import { ReviewPanel } from './review-panel';
import { StatusEditor, type StatusConflict } from './status-editor';

type State =
  | { kind: 'loading' }
  | { kind: 'loaded'; movie: MovieDetails; etag: string }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

@Component({
  selector: 'app-movie-details-page',
  imports: [RouterLink, StatusBadge, StatusEditor, ReviewPanel],
  templateUrl: './movie-details-page.html',
})
export class MovieDetailsPage {
  private readonly api = inject(MoviesApi);
  private readonly auth = inject(AuthStore);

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
    const id = current.movie.id;

    this.saving.set(true);
    this.saveError.set(null);
    this.saved.set(false);
    // Not cancelled on navigation: an unsubscribed PATCH may still commit on the server. The result
    // is applied only if the page still shows the same movie.
    this.api.update(id, { status }, current.etag).subscribe({
      next: ({ update, etag }) => {
        this.saving.set(false);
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
          `The movie is busy with another change. Try again in ${error.retryAfterSeconds ?? 1} s.`,
        );
        return;
      default:
        // 401 is handled by the interceptor (→ /login). Network/5xx: the PATCH may or may not have
        // committed — reload before retrying so the user sees the real state.
        this.saveError.set(
          error.status === 0 || error.status >= 500
            ? 'Saving failed: the service is unavailable. Reload to see whether the change was applied.'
            : error.message,
        );
    }
  }

  private load(id: string): void {
    this.request?.unsubscribe();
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
