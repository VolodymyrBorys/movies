import { HttpClient, HttpEventType, type HttpEvent } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { EMPTY, defer, from, mergeMap, repeat, takeWhile, timer, type Observable } from 'rxjs';
import type { ReviewJob } from './api.types';
import { SseParser, type SseFrame } from './sse';

/** Live review text (server format: src/modules/reviews/review-events.ts). */
export type ReviewLiveEvent =
  /** A generation attempt starts: drop the draft of earlier attempts. */
  | { type: 'attempt'; attempt: number }
  /** Next piece of draft text of `attempt` (untrusted model output, render as text only). */
  | { type: 'delta'; attempt: number; text: string }
  /** Terminal job state from the server's database: replaces the draft. Always last. */
  | { type: 'done'; job: ReviewJob }
  /** The job no longer exists. Always last. */
  | { type: 'gone' };

/** Pause before reconnecting after the server closed the stream (its 150 s cap). */
export const REVIEW_EVENTS_RECONNECT_MS = 1000;

/**
 * GET /v1/review-events/:id as an Observable. Read with HttpClient progress events (like Ask
 * streaming), not EventSource: the app's interceptor still maps errors and handles 401, and
 * HttpTestingController can drive it in tests.
 *
 * The server closes every stream after 150 s; this reconnects with `Last-Event-ID` = the last
 * frame id seen, so the draft continues instead of restarting. Completes after `done`/`gone`;
 * errors (network, 4xx/5xx) end the Observable — the caller falls back to polling the job.
 */
@Injectable({ providedIn: 'root' })
export class ReviewEventsApi {
  private readonly http = inject(HttpClient);

  stream(jobId: string, reconnectMs = REVIEW_EVENTS_RECONNECT_MS): Observable<ReviewLiveEvent> {
    return defer(() => {
      let lastId: string | null = null;

      const connection = defer(() => {
        const parser = new SseParser();
        let consumed = 0;
        const headers: Record<string, string> = { Accept: 'text/event-stream' };
        if (lastId !== null) headers['Last-Event-ID'] = lastId;

        return this.http
          .get(`/v1/review-events/${encodeURIComponent(jobId)}`, {
            observe: 'events',
            reportProgress: true,
            responseType: 'text',
            headers,
          })
          .pipe(
            mergeMap((event: HttpEvent<string>) => {
              let text: string | null;
              if (event.type === HttpEventType.DownloadProgress) text = event.partialText ?? '';
              else if (event.type === HttpEventType.Response) text = event.body ?? '';
              else return EMPTY;
              // partialText is the whole body so far: parse only what is new.
              const fresh = text.slice(consumed);
              consumed = Math.max(consumed, text.length);
              const frames = parser.push(fresh);
              for (const frame of frames) if (frame.id !== undefined) lastId = frame.id;
              return from(frames.flatMap(toLiveEvent));
            }),
          );
      });

      // A connection that completes without `done` was closed by the server's cap: reconnect.
      return connection.pipe(
        repeat({ delay: () => timer(reconnectMs) }),
        takeWhile((event) => event.type !== 'done' && event.type !== 'gone', true),
      );
    });
  }
}

/** [] for frames the UI does not know or cannot read (forward compatible). */
function toLiveEvent(frame: SseFrame): ReviewLiveEvent[] {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(frame.data) as Record<string, unknown>;
  } catch {
    return [];
  }
  const attempt = data['attempt'];
  switch (frame.event) {
    case 'attempt':
      return typeof attempt === 'number' ? [{ type: 'attempt', attempt }] : [];
    case 'delta':
      return typeof attempt === 'number' && typeof data['text'] === 'string'
        ? [{ type: 'delta', attempt, text: data['text'] }]
        : [];
    case 'done':
      return [{ type: 'done', job: data as unknown as ReviewJob }];
    case 'error':
      return [{ type: 'gone' }];
    default:
      return [];
  }
}
