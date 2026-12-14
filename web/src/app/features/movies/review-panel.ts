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
import { Router, RouterLink } from '@angular/router';
import {
  defer,
  repeat,
  retry,
  switchMap,
  takeUntil,
  takeWhile,
  throwError,
  timer,
  type Subscription,
} from 'rxjs';
import { ApiError } from '../../core/api/api-error';
import type { ReviewJob } from '../../core/api/api.types';
import { MoviesApi } from '../../core/api/movies-api';
import { ReviewEventsApi, type ReviewLiveEvent } from '../../core/api/review-events-api';
import { AuthStore } from '../../core/auth/auth-store';
import { REVIEW_LIVE_TEXT, REVIEW_POLL_CONFIG, isTerminal, pollDelay } from './review-poll';

/** Text of the attempt being generated (untrusted model output, rendered as text only). */
interface ReviewDraft {
  attempt: number;
  text: string;
}

type ReviewState =
  | { kind: 'idle' }
  | { kind: 'requesting' }
  | { kind: 'waiting'; job: ReviewJob }
  | { kind: 'done'; job: ReviewJob }
  /** Polling stopped (timeout or repeated errors); the job may still finish on the server. */
  | { kind: 'stalled'; job: ReviewJob; reason: string }
  | { kind: 'error'; message: string };

/**
 * Asynchronous review (P5.2): POST → 202 + job → follow the job until it is terminal.
 * 200 on POST = a review for this movie version already exists (no new work).
 * Following = live text stream first (draft text as it is generated, `done` from the server's
 * database); if the stream fails (network, 5xx, older API), polling GET /v1/review-jobs/:id.
 */
@Component({
  selector: 'app-review-panel',
  imports: [RouterLink],
  templateUrl: './review-panel.html',
})
export class ReviewPanel {
  private readonly api = inject(MoviesApi);
  private readonly config = inject(REVIEW_POLL_CONFIG);
  private readonly events = inject(ReviewEventsApi);
  private readonly liveText = inject(REVIEW_LIVE_TEXT);
  protected readonly auth = inject(AuthStore);
  protected readonly router = inject(Router);

  readonly movieId = input.required<string>();
  /** Current movie version: a review is generated for one version (its ETag). */
  readonly movieVersion = input.required<number>();

  protected readonly state = signal<ReviewState>({ kind: 'idle' });
  /** Live draft while waiting; null = nothing streamed (yet), or polling. */
  protected readonly draft = signal<ReviewDraft | null>(null);
  /** 429: the next POST would be rejected until Retry-After has passed. */
  protected readonly throttled = signal(false);
  protected readonly canRequest = computed(() => this.auth.hasRole('viewer'));
  protected readonly busy = computed(() => {
    const kind = this.state().kind;
    return kind === 'requesting' || kind === 'waiting';
  });

  private request: Subscription | undefined;
  private throttleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    // Another movie → stop polling the old job (GET only: cancelling it has no side effects).
    effect(() => {
      this.movieId();
      untracked(() => {
        this.request?.unsubscribe();
        this.state.set({ kind: 'idle' });
        this.draft.set(null);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.request?.unsubscribe();
      clearTimeout(this.throttleTimer);
    });
  }

  protected requestReview(): void {
    if (this.busy() || this.throttled()) return;
    this.request?.unsubscribe();
    this.state.set({ kind: 'requesting' });
    this.request = this.api.requestReview(this.movieId()).subscribe({
      next: ({ job }) => (isTerminal(job) ? this.finish(job) : this.follow(job)),
      error: (error: unknown) => this.state.set({ kind: 'error', message: this.describe(error) }),
    });
  }

  /** Resume following a stalled job — GET only, no new (billable) POST. */
  protected resume(): void {
    const current = this.state();
    if (current.kind === 'stalled') this.follow(current.job);
  }

  protected isOutdated(job: ReviewJob): boolean {
    return job.movieVersion !== this.movieVersion();
  }

  private follow(job: ReviewJob): void {
    if (this.liveText) this.watch(job);
    else this.poll(job);
  }

  /** Live text; on any stream failure → polling (the job itself is unaffected). */
  private watch(job: ReviewJob): void {
    this.request?.unsubscribe();
    this.state.set({ kind: 'waiting', job });
    this.draft.set(null);
    let finished = false;

    this.request = this.events
      .stream(job.id)
      .pipe(takeUntil(timer(this.config.maxWaitMs)))
      .subscribe({
        next: (event) => {
          if (event.type === 'done' || event.type === 'gone') finished = true;
          this.onLiveEvent(job, event);
        },
        error: () => this.poll(job),
        complete: () => {
          if (!finished) {
            this.draft.set(null);
            this.state.set({
              kind: 'stalled',
              job,
              reason: 'The review is taking longer than expected. It keeps running on the server.',
            });
          }
        },
      });
  }

  private onLiveEvent(job: ReviewJob, event: ReviewLiveEvent): void {
    const draft = this.draft();
    switch (event.type) {
      case 'attempt':
        // An older attempt's entries can still arrive after a newer one started (lease takeover).
        if (draft === null || event.attempt >= draft.attempt) {
          this.draft.set({ attempt: event.attempt, text: '' });
        }
        return;
      case 'delta':
        if (draft === null || event.attempt > draft.attempt) {
          this.draft.set({ attempt: event.attempt, text: event.text });
        } else if (event.attempt === draft.attempt) {
          this.draft.set({ attempt: draft.attempt, text: draft.text + event.text });
        }
        return;
      case 'done':
        this.finish(event.job);
        return;
      case 'gone':
        this.draft.set(null);
        this.state.set({ kind: 'stalled', job, reason: 'The review job no longer exists.' });
        return;
    }
  }

  private poll(job: ReviewJob): void {
    this.request?.unsubscribe();
    this.state.set({ kind: 'waiting', job });
    this.draft.set(null);
    let last = job;
    let failures = 0;

    const polling$ = timer(pollDelay(0, this.config)).pipe(
      // The first GET waits too: a job that was just queued is never done immediately.
      switchMap(() =>
        defer(() => this.api.getReviewJob(job.id)).pipe(
          // Transient failures (network, 5xx) are retried with backoff; anything else stops at once.
          retry({
            delay: (error: unknown, count) => {
              failures = count;
              const transient =
                error instanceof ApiError && (error.status === 0 || error.status >= 500);
              return transient && count < this.config.maxConsecutiveErrors
                ? timer(pollDelay(count, this.config))
                : throwError(() => error);
            },
            resetOnSuccess: true,
          }),
          repeat({ delay: (count) => timer(pollDelay(count, this.config)) }),
        ),
      ),
      takeWhile((polled) => !isTerminal(polled), true),
      takeUntil(timer(this.config.maxWaitMs)),
    );

    this.request = polling$.subscribe({
      next: (polled) => {
        last = polled;
        if (isTerminal(polled)) this.finish(polled);
        else this.state.set({ kind: 'waiting', job: polled });
      },
      error: (error: unknown) => {
        const reason =
          error instanceof ApiError && error.status === 404
            ? 'The review job no longer exists.'
            : `Checking the review failed ${failures} times in a row.`;
        this.state.set({ kind: 'stalled', job: last, reason });
      },
      complete: () => {
        // takeWhile completes after a terminal job; only takeUntil (timeout) leaves it non-terminal.
        if (!isTerminal(last)) {
          this.state.set({
            kind: 'stalled',
            job: last,
            reason: 'The review is taking longer than expected. It keeps running on the server.',
          });
        }
      },
    });
  }

  private finish(job: ReviewJob): void {
    this.draft.set(null);
    this.state.set({ kind: 'done', job });
  }

  private describe(error: unknown): string {
    if (!(error instanceof ApiError)) return 'The review could not be requested.';
    switch (error.code) {
      case 'RATE_LIMITED': {
        const seconds = error.retryAfterSeconds ?? 60;
        this.throttle(seconds);
        return `Too many review requests. Try again in ${seconds} s.`;
      }
      case 'MOVIE_NOT_FOUND':
        return 'This movie no longer exists.';
      case 'FORBIDDEN':
        return 'Your role does not allow requesting reviews.';
      default:
        return error.status === 0 || error.status >= 500
          ? 'The review service is unavailable. Please try again later.'
          : error.message;
    }
  }

  private throttle(seconds: number): void {
    clearTimeout(this.throttleTimer);
    this.throttled.set(true);
    this.throttleTimer = setTimeout(() => this.throttled.set(false), seconds * 1000);
  }
}
