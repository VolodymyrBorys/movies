import { HttpClient, HttpEventType, type HttpEvent } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, type Subscription } from 'rxjs';
import { ApiError } from './api-error';
import { MOVIE_STATUSES, type MovieListItem, type MovieStatus } from './api.types';
import { SseParser, type SseFrame } from './sse';

/** Live board events (server format: src/modules/movies/board-events.controller.ts). */
export type BoardLiveEvent =
  /** Live from here. The first one after (re)connecting fresh: load the board now. */
  | { type: 'ready' }
  /** The movie as it is now (snapshot; may repeat or arrive late — compare `version`). */
  | { type: 'upsert'; card: MovieListItem & { rank: string } }
  | { type: 'removed'; id: string }
  /** Resuming was impossible: reload the board after the next `ready`. */
  | { type: 'reset' }
  /** The connection failed; reconnecting with backoff. */
  | { type: 'disconnected' };

export interface BoardEventsOptions {
  /** Pause before reconnecting after the server closed the stream (its ~2 min lifetime). */
  reconnectMs?: number;
  /** Backoff after failures: base · 2^(n−1), capped, × [0.5, 1) jitter. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

const DEFAULTS: Required<BoardEventsOptions> = {
  reconnectMs: 250,
  backoffBaseMs: 1_000,
  backoffMaxMs: 30_000,
};

/**
 * GET /v1/board-events as one long-lived Observable that reconnects by itself:
 * - after the server closes a stream (lifetime) → at once, with `Last-Event-ID` = the last id seen,
 *   so nothing is missed (the server replays the gap);
 * - after a network error / 5xx → with exponential backoff + jitter, also resuming;
 * - after `reset` → without `Last-Event-ID` (the client reloads the board on the next `ready`).
 * Errors (ends) only on 401/403: no session → the board stays static. HttpClient progress events,
 * not EventSource, as for live review text: the error interceptor and HttpTestingController apply.
 */
@Injectable({ providedIn: 'root' })
export class BoardEventsApi {
  private readonly http = inject(HttpClient);

  stream(options: BoardEventsOptions = {}): Observable<BoardLiveEvent> {
    const { reconnectMs, backoffBaseMs, backoffMaxMs } = { ...DEFAULTS, ...options };

    const http = this.http;
    return new Observable<BoardLiveEvent>((subscriber) => {
      let lastId: string | null = null;
      let failures = 0;
      let connection: Subscription | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let closed = false;

      const connect = (): void => {
        const parser = new SseParser();
        let consumed = 0;
        const headers: Record<string, string> = { Accept: 'text/event-stream' };
        if (lastId !== null) headers['Last-Event-ID'] = lastId;

        connection = http
          .get('/v1/board-events', {
            observe: 'events',
            reportProgress: true,
            responseType: 'text',
            headers,
          })
          .subscribe({
            next: (event: HttpEvent<string>) => {
              let text: string;
              if (event.type === HttpEventType.DownloadProgress) text = event.partialText ?? '';
              else if (event.type === HttpEventType.Response) text = event.body ?? '';
              else return;
              // partialText is the whole body so far: parse only what is new.
              const fresh = text.slice(consumed);
              consumed = Math.max(consumed, text.length);
              for (const frame of parser.push(fresh)) {
                if (frame.id !== undefined) lastId = frame.id;
                const live = toLiveEvent(frame);
                if (live === null) continue;
                if (live.type === 'ready') failures = 0;
                if (live.type === 'reset') lastId = null;
                subscriber.next(live);
              }
            },
            error: (error: unknown) => {
              if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
                subscriber.error(error);
                return;
              }
              failures += 1;
              subscriber.next({ type: 'disconnected' });
              const backoff = Math.min(backoffMaxMs, backoffBaseMs * 2 ** (failures - 1));
              schedule(backoff * (0.5 + Math.random() / 2));
            },
            complete: () => schedule(reconnectMs),
          });
      };
      const schedule = (delayMs: number): void => {
        if (closed) return;
        timer = setTimeout(connect, delayMs);
      };

      connect();
      return () => {
        closed = true;
        connection?.unsubscribe();
        if (timer !== null) clearTimeout(timer);
      };
    });
  }
}

/** null for frames the UI does not know or cannot read (forward compatible). */
function toLiveEvent(frame: SseFrame): BoardLiveEvent | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(frame.data) as Record<string, unknown>;
  } catch {
    return null;
  }
  switch (frame.event) {
    case 'ready':
      return { type: 'ready' };
    case 'reset':
      return { type: 'reset' };
    case 'removed':
      return typeof data['id'] === 'string' ? { type: 'removed', id: data['id'] } : null;
    case 'upsert': {
      const { id, title, status, rank, version } = data;
      if (
        typeof id !== 'string' ||
        typeof title !== 'string' ||
        typeof rank !== 'string' ||
        typeof version !== 'number' ||
        !MOVIE_STATUSES.includes(status as MovieStatus)
      ) {
        return null;
      }
      return { type: 'upsert', card: { id, title, status: status as MovieStatus, rank, version } };
    }
    default:
      return null;
  }
}
