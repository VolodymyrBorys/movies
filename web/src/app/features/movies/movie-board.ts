import { CdkDrag, CdkDropList, CdkDropListGroup, type CdkDragDrop } from '@angular/cdk/drag-drop';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { Subscription } from 'rxjs';
import { ApiError } from '../../core/api/api-error';
import {
  MOVIE_STATUSES,
  type BoardPosition,
  type MovieListItem,
  type MovieStatus,
} from '../../core/api/api.types';
import { MoviesApi } from '../../core/api/movies-api';
import { AuthStore } from '../../core/auth/auth-store';
import { StatusBadge } from '../../shared/ui/status-badge';
import {
  SAVE_RETRY_CONFIG,
  isUncertainSaveError,
  newIdempotencyKey,
  retryUncertainSave,
} from './save-retry';

export const BOARD_PAGE_SIZE = 20;

interface Column {
  cards: MovieListItem[];
  nextCursor: string | null;
  loading: boolean;
  error: string | null;
}

/** One intended move: a retry resends exactly this (same body, If-Match and key). */
interface PendingMove {
  movieId: string;
  title: string;
  status: MovieStatus;
  position: BoardPosition;
  etag: string;
  key: string;
}

const emptyColumn = (): Column => ({ cards: [], nextCursor: null, loading: false, error: null });

/**
 * Board: one column per status, each in the manual board order (`sort=rank`) with its own keyset
 * "Load more". A drop sends the card's new neighbours (never a rank) in a PATCH with If-Match
 * (the version shown) and an Idempotency-Key; the server places it between them.
 *
 * The card moves at once (optimistic). One move at a time: dragging is off while a move is in
 * flight or its outcome is unknown, so the next drop never names a neighbour whose new place the
 * server hasn't confirmed. On a definite rejection (412 changed by someone, 409 neighbours moved,
 * 404, 403) the board reloads from the server instead of undoing locally — other cards may have
 * changed too. Uncertain outcomes (network/5xx) are retried with the same key, then offered as
 * "Retry" (applied at most once).
 */
@Component({
  selector: 'app-movie-board',
  imports: [RouterLink, StatusBadge, CdkDropListGroup, CdkDropList, CdkDrag],
  templateUrl: './movie-board.html',
})
export class MovieBoard {
  private readonly api = inject(MoviesApi);
  private readonly auth = inject(AuthStore);
  private readonly retryConfig = inject(SAVE_RETRY_CONFIG);

  protected readonly statuses = MOVIE_STATUSES;
  protected readonly columns = signal<Record<MovieStatus, Column>>({
    draft: emptyColumn(),
    published: emptyColumn(),
    archived: emptyColumn(),
  });

  /** UX only: the API checks the admin role on PATCH (403 otherwise). */
  protected readonly canEdit = computed(() => this.auth.hasRole('admin'));
  protected readonly saving = signal(false);
  /** Set while the outcome of a move is unknown: "Retry" resends it with the same key. */
  protected readonly pending = signal<PendingMove | null>(null);
  protected readonly moveError = signal<string | null>(null);
  protected readonly dragDisabled = computed(
    () => !this.canEdit() || this.saving() || this.pending() !== null,
  );

  private readonly requests = new Map<MovieStatus, Subscription>();

  constructor() {
    this.loadAll();
    inject(DestroyRef).onDestroy(() => {
      // Column reads are cancelled; a PATCH in flight is not (it may still commit).
      for (const request of this.requests.values()) request.unsubscribe();
    });
  }

  protected loadMore(status: MovieStatus): void {
    const column = this.columns()[status];
    if (column.nextCursor === null || column.loading) return;
    this.fetch(status, column.nextCursor);
  }

  protected retryColumn(status: MovieStatus): void {
    const column = this.columns()[status];
    this.fetch(status, column.cards.length > 0 ? (column.nextCursor ?? undefined) : undefined);
  }

  /** Shows the server's state again; an unknown move outcome is no longer offered as "Retry". */
  protected reloadBoard(): void {
    this.pending.set(null);
    this.moveError.set(null);
    this.loadAll();
  }

  protected retryMove(): void {
    const move = this.pending();
    if (move !== null && !this.saving()) this.send(move);
  }

  protected drop(event: CdkDragDrop<MovieStatus, MovieStatus, MovieListItem>): void {
    this.place(
      event.item.data,
      event.previousContainer.data,
      event.container.data,
      event.previousIndex,
      event.currentIndex,
    );
  }

  /** Keyboard alternative to dragging (CDK drag is pointer-only). */
  protected onMoveSelect(event: Event, card: MovieListItem, from: MovieStatus): void {
    const select = event.target;
    if (!(select instanceof HTMLSelectElement)) return;
    const action = select.value;
    select.value = '';
    const index = this.columns()[from].cards.findIndex((c) => c.id === card.id);
    if (index < 0) return;

    if (action === 'up') this.place(card, from, from, index, index - 1);
    else if (action === 'down') this.place(card, from, from, index, index + 1);
    else {
      const to = MOVIE_STATUSES.find((s) => action === `to:${s}`);
      if (to !== undefined) this.place(card, from, to, index, 0);
    }
  }

  private place(
    card: MovieListItem,
    from: MovieStatus,
    to: MovieStatus,
    fromIndex: number,
    toIndex: number,
  ): void {
    if (this.dragDisabled() || (from === to && fromIndex === toIndex)) return;

    const current = this.columns();
    const source = [...current[from].cards];
    if (source[fromIndex]?.id !== card.id) return; // the column changed under the gesture
    source.splice(fromIndex, 1);
    const target = from === to ? source : [...current[to].cards];
    const index = Math.max(0, Math.min(toIndex, target.length));
    target.splice(index, 0, { ...card, status: to });

    // Neighbours as the user sees them. Below the last LOADED card = directly below it (the
    // server keeps the card above unloaded ones), not the end of the whole column.
    const position: BoardPosition = {
      aboveId: target[index - 1]?.id ?? null,
      belowId: target[index + 1]?.id ?? null,
    };

    this.columns.update((cols) => ({
      ...cols,
      [from]: { ...cols[from], cards: source },
      [to]: { ...cols[to], cards: target },
    }));
    this.send({
      movieId: card.id,
      title: card.title,
      status: to,
      position,
      // The server's ETag is the version in quotes (src/modules/movies/etag.ts).
      etag: `"${card.version}"`,
      key: newIdempotencyKey(),
    });
  }

  private send(move: PendingMove): void {
    this.saving.set(true);
    this.moveError.set(null);
    this.pending.set(null);
    this.api
      .update(move.movieId, { status: move.status, position: move.position }, move.etag, move.key)
      .pipe(retryUncertainSave(this.retryConfig))
      .subscribe({
        next: ({ update }) => {
          this.saving.set(false);
          this.columns.update((cols) => {
            const column = cols[update.status];
            return {
              ...cols,
              [update.status]: {
                ...column,
                cards: column.cards.map((c) =>
                  c.id === update.id ? { ...c, status: update.status, version: update.version } : c,
                ),
              },
            };
          });
        },
        error: (error: unknown) => {
          this.saving.set(false);
          if (isUncertainSaveError(error)) {
            // The card stays where it was dropped; its real place is unknown until a retry or reload.
            this.pending.set(move);
            this.moveError.set(
              `"${move.title}" may not be saved: the service is unavailable. Retrying is safe — the move is applied at most once.`,
            );
            return;
          }
          this.moveError.set(describeMoveError(error, move.title));
          this.loadAll();
        },
      });
  }

  private loadAll(): void {
    for (const status of MOVIE_STATUSES) {
      this.columns.update((cols) => ({ ...cols, [status]: emptyColumn() }));
      this.fetch(status, undefined);
    }
  }

  private fetch(status: MovieStatus, cursor: string | undefined): void {
    this.requests.get(status)?.unsubscribe();
    this.patchColumn(status, { loading: true, error: null });
    const request = this.api
      .list({
        limit: BOARD_PAGE_SIZE,
        sort: 'rank',
        status,
        ...(cursor === undefined ? {} : { cursor }),
      })
      .subscribe({
        next: (page) =>
          this.columns.update((cols) => ({
            ...cols,
            [status]: {
              cards: cursor === undefined ? page.data : [...cols[status].cards, ...page.data],
              nextCursor: page.hasMore ? page.nextCursor : null,
              loading: false,
              error: null,
            },
          })),
        error: (error: unknown) =>
          this.patchColumn(status, { loading: false, error: describeLoadError(error) }),
      });
    this.requests.set(status, request);
  }

  private patchColumn(status: MovieStatus, patch: Partial<Column>): void {
    this.columns.update((cols) => ({ ...cols, [status]: { ...cols[status], ...patch } }));
  }
}

function describeMoveError(error: unknown, title: string): string {
  if (!(error instanceof ApiError)) return `Moving "${title}" failed. The board was reloaded.`;
  switch (error.code) {
    case 'PRECONDITION_FAILED':
      return `"${title}" was changed by someone else. The board was reloaded — check it and move again.`;
    case 'POSITION_CONFLICT':
      return 'The board changed in the meantime. It was reloaded — drop the card again.';
    case 'MOVIE_NOT_FOUND':
      return `"${title}" no longer exists. The board was reloaded.`;
    case 'FORBIDDEN':
      return 'Your role does not allow changing movies.';
    case 'RESOURCE_LOCKED':
      return `"${title}" is busy with another change. The board was reloaded — try again.`;
    default:
      return `Moving "${title}" failed: ${error.message}. The board was reloaded.`;
  }
}

function describeLoadError(error: unknown): string {
  if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
    return 'Could not load: the service is unavailable.';
  }
  if (error instanceof ApiError && error.code === 'VALIDATION_ERROR') {
    return 'This page of the column is no longer valid. Reload the board.';
  }
  return error instanceof Error ? error.message : 'Could not load.';
}
