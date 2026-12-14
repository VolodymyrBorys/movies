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
import type { MovieListItem, MovieSort } from '../../core/api/api.types';
import { MoviesApi } from '../../core/api/movies-api';
import { StatusBadge } from '../../shared/ui/status-badge';
import { MovieBoard } from './movie-board';

export const PAGE_SIZE = 20;

/**
 * Keyset pagination with "Load more": the API gives an opaque `nextCursor`, so there are no page
 * numbers and no "jump to page N" (that would need OFFSET). Rows inserted before the cursor never
 * shift the next page. Sort lives in the URL (`?sort=asc`) so a list is shareable and survives reload.
 * `?view=board` shows the same movies as a board (MovieBoard, its own requests) instead.
 */
@Component({
  selector: 'app-movie-list-page',
  imports: [RouterLink, StatusBadge, MovieBoard],
  templateUrl: './movie-list-page.html',
})
export class MovieListPage {
  private readonly api = inject(MoviesApi);

  /** `?sort=` query param (router input binding); anything but "asc" means newest first. */
  readonly sort = input<string | undefined>();
  protected readonly order = computed<MovieSort>(() => (this.sort() === 'asc' ? 'asc' : 'desc'));
  /** `?view=` query param; anything but "board" means the list. */
  readonly view = input<string | undefined>();
  protected readonly board = computed(() => this.view() === 'board');

  protected readonly movies = signal<MovieListItem[]>([]);
  protected readonly nextCursor = signal<string | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  /** First page answered at least once (distinguishes "empty list" from "not loaded yet"). */
  protected readonly loaded = signal(false);

  private request: Subscription | undefined;

  constructor() {
    // A new sort starts a new list; the in-flight request of the old one is cancelled, so a late
    // response can never be appended to the wrong list.
    // The board loads its own columns: the list makes no request while it is shown.
    effect(() => {
      const order = this.order();
      const board = this.board();
      untracked(() => {
        this.request?.unsubscribe();
        if (!board) this.reset(order);
      });
    });
    inject(DestroyRef).onDestroy(() => this.request?.unsubscribe());
  }

  protected loadMore(): void {
    const cursor = this.nextCursor();
    if (cursor === null || this.loading()) return;
    this.fetch(this.order(), cursor);
  }

  protected retry(): void {
    const cursor = this.nextCursor();
    if (cursor === null) this.reset(this.order());
    else this.fetch(this.order(), cursor);
  }

  private reset(order: MovieSort): void {
    this.movies.set([]);
    this.nextCursor.set(null);
    this.loaded.set(false);
    this.fetch(order, undefined);
  }

  private fetch(order: MovieSort, cursor: string | undefined): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.error.set(null);
    this.request = this.api
      .list({ limit: PAGE_SIZE, sort: order, ...(cursor === undefined ? {} : { cursor }) })
      .subscribe({
        next: (page) => {
          this.movies.update((current) => [...current, ...page.data]);
          this.nextCursor.set(page.hasMore ? page.nextCursor : null);
          this.loaded.set(true);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.error.set(describe(error));
          this.loading.set(false);
        },
      });
  }
}

function describe(error: unknown): string {
  if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
    return 'Movies could not be loaded: the service is unavailable.';
  }
  if (error instanceof ApiError && error.code === 'VALIDATION_ERROR') {
    // e.g. a cursor from an older API version.
    return 'This page of the list is no longer valid. Reload the list.';
  }
  return error instanceof Error ? error.message : 'Movies could not be loaded.';
}
