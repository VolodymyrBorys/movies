import { Component, computed, input, linkedSignal, output } from '@angular/core';
import { MOVIE_STATUSES, type MovieStatus } from '../../core/api/api.types';

/** A rejected save (412): what the user wanted, shown next to the movie's current state. */
export interface StatusConflict {
  wanted: MovieStatus;
}

/**
 * Presentational: picks a status and asks the page to save it. The page owns the request, the ETag
 * and the conflict flow, so this component never talks to the API.
 */
@Component({
  selector: 'app-status-editor',
  templateUrl: './status-editor.html',
})
export class StatusEditor {
  readonly current = input.required<MovieStatus>();
  readonly version = input.required<number>();
  readonly busy = input(false);
  readonly conflict = input<StatusConflict | null>(null);

  readonly save = output<MovieStatus>();
  readonly discard = output();

  protected readonly statuses = MOVIE_STATUSES;
  /** Follows the movie (and a conflict's wanted value) until the user picks something. */
  protected readonly selected = linkedSignal<MovieStatus>(
    () => this.conflict()?.wanted ?? this.current(),
  );
  /** The API bumps `version` even for an unchanged status — don't send no-op writes. */
  protected readonly unchanged = computed(() => this.selected() === this.current());

  protected select(status: MovieStatus): void {
    this.selected.set(status);
  }

  protected submit(): void {
    if (this.busy() || this.unchanged()) return;
    this.save.emit(this.selected());
  }
}
