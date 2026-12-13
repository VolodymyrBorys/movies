import { HttpEventType } from '@angular/common/http';
import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { firstValueFrom, toArray } from 'rxjs';
import { httpTestingProviders } from '../auth/test-helpers';
import type { ReviewJob } from './api.types';
import { ReviewEventsApi } from './review-events-api';

const URL = '/v1/review-events/job-1';

const done: ReviewJob = {
  id: 'job-1',
  movieId: '00000000-0000-4000-8000-000000000001',
  movieVersion: 3,
  status: 'succeeded',
  attempts: 1,
  review: 'Hello world',
  model: 'qwen3:8b',
  createdAt: '2026-12-13T10:00:00.000001Z',
  startedAt: null,
  finishedAt: null,
};

const frame = (event: string, data: unknown, id?: string) =>
  `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('ReviewEventsApi.stream', () => {
  let api: ReviewEventsApi;
  let backend: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), ...httpTestingProviders()] });
    api = TestBed.inject(ReviewEventsApi);
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  async function nextRequest(): Promise<TestRequest> {
    for (let i = 0; i < 100; i++) {
      const [req] = backend.match(URL);
      if (req) return req;
      await sleep(2);
    }
    throw new Error(`no GET ${URL}`);
  }

  it('turns progressive text into events and completes after done', async () => {
    const events = firstValueFrom(api.stream('job-1').pipe(toArray()));
    const req = await nextRequest();
    expect(req.request.method).toBe('GET');
    expect(req.request.headers.get('Accept')).toBe('text/event-stream');
    expect(req.request.headers.has('Last-Event-ID')).toBe(false);

    const body =
      'retry: 3000\n\n' +
      frame('attempt', { attempt: 1 }, '1-0') +
      frame('delta', { attempt: 1, text: 'Hello ' }, '1-1') +
      ': ping\n\n';
    // partialText is cumulative; the second chunk completes a cut frame.
    req.event({ type: HttpEventType.DownloadProgress, loaded: 1, partialText: body.slice(0, 40) });
    req.event({ type: HttpEventType.DownloadProgress, loaded: 2, partialText: body });
    req.flush(body + frame('delta', { attempt: 1, text: 'world' }, '1-2') + frame('done', done));

    expect(await events).toEqual([
      { type: 'attempt', attempt: 1 },
      { type: 'delta', attempt: 1, text: 'Hello ' },
      { type: 'delta', attempt: 1, text: 'world' },
      { type: 'done', job: done },
    ]);
  });

  it('reconnects with Last-Event-ID after the server closed the stream without done', async () => {
    const events = firstValueFrom(api.stream('job-1', 0).pipe(toArray()));

    (await nextRequest()).flush(
      frame('attempt', { attempt: 2 }, '7-0') + frame('delta', { attempt: 2, text: 'a' }, '7-1'),
    );

    const second = await nextRequest();
    expect(second.request.headers.get('Last-Event-ID')).toBe('7-1');
    second.flush(frame('done', done));

    expect((await events).map((e) => e.type)).toEqual(['attempt', 'delta', 'done']);
  });

  it('maps the server `error` event (job gone) to `gone` and completes', async () => {
    const events = firstValueFrom(api.stream('job-1').pipe(toArray()));
    (await nextRequest()).flush(frame('error', { code: 'REVIEW_JOB_NOT_FOUND', message: 'x' }));

    expect(await events).toEqual([{ type: 'gone' }]);
  });

  it('ignores unknown events and unreadable data', async () => {
    const events = firstValueFrom(api.stream('job-1').pipe(toArray()));
    (await nextRequest()).flush(
      frame('future', { x: 1 }) +
        'event: delta\ndata: {oops\n\n' +
        frame('delta', { attempt: 1 }) +
        frame('done', done),
    );

    expect(await events).toEqual([{ type: 'done', job: done }]);
  });

  it('errors on an HTTP failure (the caller falls back to polling)', async () => {
    const events = firstValueFrom(api.stream('job-1').pipe(toArray()));
    (await nextRequest()).flush(
      { error: { code: 'REVIEW_STREAM_BUSY', message: 'busy' } },
      { status: 503, statusText: 'Service Unavailable' },
    );

    await expect(events).rejects.toBeTruthy();
  });
});
