import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { Subscription } from 'rxjs';
import { httpTestingProviders } from '../auth/test-helpers';
import { ApiError } from './api-error';
import { BoardEventsApi, type BoardLiveEvent } from './board-events-api';

const URL = '/v1/board-events';
const MOVIE = '00000000-0000-4000-8000-000000000001';

const frame = (event: string, data: unknown, id?: string) =>
  `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('BoardEventsApi.stream', () => {
  let api: BoardEventsApi;
  let backend: HttpTestingController;
  let events: BoardLiveEvent[];
  let error: unknown;
  let subscription: Subscription;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), ...httpTestingProviders()] });
    api = TestBed.inject(BoardEventsApi);
    backend = TestBed.inject(HttpTestingController);
    events = [];
    error = undefined;
    subscription = api
      .stream({ reconnectMs: 1, backoffBaseMs: 1, backoffMaxMs: 2 })
      .subscribe({ next: (e) => events.push(e), error: (e: unknown) => (error = e) });
  });

  afterEach(() => {
    subscription.unsubscribe();
    backend.verify();
  });

  async function nextRequest(): Promise<TestRequest> {
    for (let i = 0; i < 200; i++) {
      const [req] = backend.match(URL);
      if (req) return req;
      await sleep(2);
    }
    throw new Error(`no GET ${URL}`);
  }

  it('parses ready / upsert / removed; skips unknown and malformed frames', async () => {
    const req = await nextRequest();
    expect(req.request.headers.get('Accept')).toBe('text/event-stream');
    expect(req.request.headers.has('Last-Event-ID')).toBe(false);

    req.flush(
      'retry: 3000\n\n' +
        frame('ready', {}, '5-0') +
        frame(
          'upsert',
          { id: MOVIE, title: 'Heat', status: 'draft', rank: '1.5', version: 2 },
          '6-0',
        ) +
        frame(
          'upsert',
          { id: MOVIE, title: 'Heat', status: 'deleted', rank: '1', version: 2 },
          '7-0',
        ) +
        frame('removed', { id: MOVIE }, '8-0') +
        frame('future', { x: 1 }, '9-0') +
        ': ping\n\n',
    );
    await sleep(5);

    expect(events).toEqual([
      { type: 'ready' },
      {
        type: 'upsert',
        card: { id: MOVIE, title: 'Heat', status: 'draft', rank: '1.5', version: 2 },
      },
      { type: 'removed', id: MOVIE },
    ]);
    // The server closed the stream (lifetime): reconnect, resuming after the last id seen.
    const again = await nextRequest();
    expect(again.request.headers.get('Last-Event-ID')).toBe('9-0');
  });

  it('after `reset` reconnects without Last-Event-ID', async () => {
    (await nextRequest()).flush(frame('ready', {}, '5-0') + frame('reset', { reason: 'trimmed' }));
    const again = await nextRequest();
    expect(again.request.headers.has('Last-Event-ID')).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['ready', 'reset']);
  });

  it('a failed connection emits `disconnected` and retries, resuming from the last id', async () => {
    (await nextRequest()).flush(frame('ready', {}, '5-0'));
    const second = await nextRequest();
    second.flush({ error: { code: 'X', message: 'x' } }, { status: 503, statusText: 'x' });
    const third = await nextRequest();

    expect(events.map((e) => e.type)).toEqual(['ready', 'disconnected']);
    expect(third.request.headers.get('Last-Event-ID')).toBe('5-0');
  });

  it('401 ends the stream with the error (no session: the board stays static)', async () => {
    (await nextRequest()).flush(
      { error: { code: 'UNAUTHENTICATED', message: 'x' } },
      { status: 401, statusText: 'x' },
    );
    await sleep(5);

    expect(error).toBeInstanceOf(ApiError);
    expect(backend.match(URL)).toEqual([]);
  });
});
