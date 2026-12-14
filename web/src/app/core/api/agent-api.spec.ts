import { HttpEventType } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { firstValueFrom, toArray } from 'rxjs';
import { httpTestingProviders } from '../auth/test-helpers';
import { AgentApi, type AgentStreamEvent } from './agent-api';
import { ApiError } from './api-error';
import type { AgentAnswer } from './api.types';

const URL = '/v1/agent/ask/stream';

const result: AgentAnswer = {
  answer: 'Hello world',
  stopReason: 'answered',
  model: 'qwen3:8b',
  steps: 1,
  toolCalls: [],
  usage: { inputTokens: 10, outputTokens: 2 },
  durationMs: 1000,
};

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe('AgentApi.askStream', () => {
  let api: AgentApi;
  let backend: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), ...httpTestingProviders()] });
    api = TestBed.inject(AgentApi);
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('POSTs the question and turns progressive text into events, ending with done', async () => {
    const events = firstValueFrom(api.askStream('Hi?').pipe(toArray()));
    const req = backend.expectOne(URL);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ question: 'Hi?' });
    expect(req.request.responseType).toBe('text');

    // partialText is cumulative; the second chunk cuts a frame in half.
    const body = frame('step', { step: 1 }) + ': ping\n\n' + frame('delta', { text: 'Hello ' });
    const rest = frame('delta', { text: 'world' }) + frame('done', result);
    req.event({ type: HttpEventType.DownloadProgress, loaded: 1, partialText: body.slice(0, 20) });
    req.event({ type: HttpEventType.DownloadProgress, loaded: 2, partialText: body });
    req.flush(body + rest);

    expect(await events).toEqual<AgentStreamEvent[]>([
      { type: 'step', step: 1 },
      { type: 'delta', text: 'Hello ' },
      { type: 'delta', text: 'world' },
      { type: 'done', result },
    ]);
  });

  it('sends think: true only when asked (default: server decides, thinking off)', () => {
    api.askStream('a').subscribe();
    api.askStream('b', { think: true }).subscribe();
    const [plain, thorough] = backend.match(URL);
    expect(plain!.request.body).toEqual({ question: 'a' });
    expect(thorough!.request.body).toEqual({ question: 'b', think: true });
    plain!.flush(frame('done', result));
    thorough!.flush(frame('done', result));
  });

  it('an error event becomes an ApiError with the server code', async () => {
    const events = firstValueFrom(api.askStream('Hi?').pipe(toArray()));
    backend
      .expectOne(URL)
      .flush(
        frame('step', { step: 1 }) +
          frame('error', { code: 'DEADLINE_EXCEEDED', message: 'Request deadline exceeded' }),
      );

    const error = await events.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('DEADLINE_EXCEEDED');
  });

  it('a stream that ends without done is an error', async () => {
    const events = firstValueFrom(api.askStream('Hi?').pipe(toArray()));
    backend.expectOne(URL).flush(frame('delta', { text: 'cut' }));

    const error = await events.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).toContain('ended before');
  });

  it('errors before the stream (JSON body as text) keep code and Retry-After', async () => {
    const events = firstValueFrom(api.askStream('Hi?').pipe(toArray()));
    backend
      .expectOne(URL)
      .flush(
        JSON.stringify({ error: { code: 'AGENT_BUSY', message: 'Agent is busy, retry later' } }),
        {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'Retry-After': '15' },
        },
      );

    const error = await events.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('AGENT_BUSY');
    expect((error as ApiError).retryAfterSeconds).toBe(15);
  });
});
