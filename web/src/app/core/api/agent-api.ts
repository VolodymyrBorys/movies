import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { map, type Observable } from 'rxjs';
import type { AgentAnswer, AgentAskResponse } from './api.types';

/**
 * POST /v1/agent/ask (P8.6): one synchronous agent run on local Ollama, typically 10–60 s,
 * bounded by the server at ~150 s. Unsubscribing aborts the request; the API then cancels the
 * run (it watches the client disconnect). Never retried here: every attempt is a new run.
 */
@Injectable({ providedIn: 'root' })
export class AgentApi {
  private readonly http = inject(HttpClient);

  ask(question: string): Observable<AgentAnswer> {
    return this.http
      .post<AgentAskResponse>('/v1/agent/ask', { question })
      .pipe(map((response) => response.data));
  }
}
