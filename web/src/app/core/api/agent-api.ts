import { HttpClient, HttpEventType, type HttpEvent } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { EMPTY, defer, from, mergeMap, takeWhile, type Observable } from 'rxjs';
import { ApiError, CLIENT_ERROR_CODES } from './api-error';
import type { AgentAnswer, AgentToolName } from './api.types';
import { SseParser, type SseFrame } from './sse';

/** Progress of one streamed run (server format: src/modules/agent/agent-sse.ts). */
export type AgentStreamEvent =
  /** A model call starts (also a retry): drop the draft text. */
  | { type: 'step'; step: number }
  | { type: 'tool'; tool: AgentToolName }
  /** Next piece of answer text (untrusted model output). */
  | { type: 'delta'; text: string }
  /** Final outcome; `result.answer` replaces the draft. Always the last event. */
  | { type: 'done'; result: AgentAnswer };

/**
 * POST /v1/agent/ask/stream: one agent run on local Ollama, answer streamed as SSE. Read with
 * HttpClient progress events (`partialText`), so the app's interceptor still maps errors and
 * handles 401. Unsubscribing aborts the request; the API then cancels the run. Never retried
 * here: every attempt is a new run.
 *
 * Errors: before the stream starts → ApiError with the HTTP status (429, 503 AGENT_BUSY, ...);
 * an `error` event after it started → ApiError with status 200 and the server's code.
 */
@Injectable({ providedIn: 'root' })
export class AgentApi {
  private readonly http = inject(HttpClient);

  /**
   * @param options.think true = the model reasons before answering (slower first word, usually
   *   more careful); omitted = server default (AGENT_THINK, off).
   */
  askStream(question: string, options: { think?: boolean } = {}): Observable<AgentStreamEvent> {
    return defer(() => {
      const parser = new SseParser();
      let consumed = 0;
      let done = false;

      return this.http
        .post('/v1/agent/ask/stream', options.think ? { question, think: true } : { question }, {
          observe: 'events',
          reportProgress: true,
          responseType: 'text',
          headers: { Accept: 'text/event-stream' },
        })
        .pipe(
          mergeMap((event: HttpEvent<string>) => {
            let text: string | undefined;
            if (event.type === HttpEventType.DownloadProgress) {
              text = event.partialText;
            } else if (event.type === HttpEventType.Response) {
              text = event.body ?? '';
            } else {
              return EMPTY;
            }
            // partialText is the whole body so far: parse only what is new.
            const fresh = (text ?? '').slice(consumed);
            consumed = Math.max(consumed, text?.length ?? 0);
            const events = parser.push(fresh).flatMap(toStreamEvent);
            if (events.some((e) => e.type === 'done')) done = true;
            if (event.type === HttpEventType.Response && !done) {
              throw new ApiError(
                0,
                CLIENT_ERROR_CODES.unexpected,
                'The answer stream ended before the run finished',
              );
            }
            return from(events);
          }),
          takeWhile((event) => event.type !== 'done', true),
        );
    });
  }
}

/** [] for frames the UI does not know (forward compatible); throws for `error`. */
function toStreamEvent(frame: SseFrame): AgentStreamEvent[] {
  const data = JSON.parse(frame.data) as Record<string, unknown>;
  switch (frame.event) {
    case 'step':
      return [{ type: 'step', step: Number(data['step']) }];
    case 'tool':
      return [{ type: 'tool', tool: data['tool'] as AgentToolName }];
    case 'delta':
      return typeof data['text'] === 'string' ? [{ type: 'delta', text: data['text'] }] : [];
    case 'done':
      return [{ type: 'done', result: data as unknown as AgentAnswer }];
    case 'error':
      throw new ApiError(
        200,
        typeof data['code'] === 'string' ? data['code'] : CLIENT_ERROR_CODES.unexpected,
        typeof data['message'] === 'string' ? data['message'] : 'The agent run failed',
      );
    default:
      return [];
  }
}
