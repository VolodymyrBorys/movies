import { HttpEventType } from '@angular/common/http';
import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { ReviewJob, SessionUser } from '../../core/api/api.types';
import { AuthStore } from '../../core/auth/auth-store';
import { flushMe, httpTestingProviders, viewer } from '../../core/auth/test-helpers';
import { ReviewPanel } from './review-panel';
import { REVIEW_LIVE_TEXT, REVIEW_POLL_CONFIG, type ReviewPollConfig } from './review-poll';

const MOVIE_ID = '00000000-0000-4000-8000-000000000001';
const POST_URL = `/v1/movies/${MOVIE_ID}/review`;
const JOB_URL = '/v1/review-jobs/job-1';

// Real timers with tiny delays: fake timers stall zoneless `whenStable` (see login-page.spec).
const config: ReviewPollConfig = {
  initialDelayMs: 5,
  maxDelayMs: 10,
  maxWaitMs: 400,
  maxConsecutiveErrors: 2,
};

const job = (over: Partial<ReviewJob> = {}): ReviewJob => ({
  id: 'job-1',
  movieId: MOVIE_ID,
  movieVersion: 3,
  status: 'queued',
  attempts: 0,
  review: null,
  model: null,
  createdAt: '2026-12-12T10:00:00.000001Z',
  startedAt: null,
  finishedAt: null,
  ...over,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let liveText = false;

describe('ReviewPanel', () => {
  let fixture: ComponentFixture<ReviewPanel>;
  let backend: HttpTestingController;
  let root: HTMLElement;

  async function render(user: SessionUser | null, movieVersion = 3): Promise<void> {
    const session = TestBed.inject(AuthStore).ensureLoaded();
    flushMe(user);
    await session;
    fixture = TestBed.createComponent(ReviewPanel);
    fixture.componentRef.setInput('movieId', MOVIE_ID);
    fixture.componentRef.setInput('movieVersion', movieVersion);
    await settle();
    root = fixture.nativeElement as HTMLElement;
  }

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  /** Waits (real time) until the panel has sent the next request. */
  async function next(method: string, url: string): Promise<TestRequest> {
    for (let i = 0; i < 200; i++) {
      const [req] = backend.match((r) => r.method === method && r.url === url);
      if (req) return req;
      await sleep(2);
    }
    throw new Error(`no ${method} ${url}`);
  }

  const button = () => root.querySelector<HTMLButtonElement>('section > button');
  const text = () => root.textContent ?? '';

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        ...httpTestingProviders(),
        { provide: REVIEW_POLL_CONFIG, useValue: config },
        // Polling specs: the live text path has its own describe below. A factory, read when the
        // panel is created: the nested describe flips `liveText` after the module is instantiated.
        { provide: REVIEW_LIVE_TEXT, useFactory: () => liveText },
      ],
    });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('asks an anonymous user to log in and offers no request button', async () => {
    await render(null);
    expect(root.querySelector('a')?.textContent).toContain('Log in');
    expect(button()).toBeNull();
  });

  it('POSTs once on click, then polls the job by GET until it succeeds, then stops', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    await settle();
    expect(text()).toContain('Generating');
    expect(button()?.disabled).toBe(true);

    (await next('GET', JOB_URL)).flush({ data: job({ status: 'running', attempts: 1 }) });
    await settle();
    expect(text()).toContain('job running, attempt 1');

    (await next('GET', JOB_URL)).flush({
      data: job({
        status: 'succeeded',
        attempts: 1,
        review: 'A quiet, precise film.',
        model: 'stub',
      }),
    });
    await settle();
    expect(root.querySelector('blockquote')?.textContent).toContain('A quiet, precise film.');
    expect(text()).toContain('Model: stub');

    await sleep(50);
    backend.expectNone(JOB_URL); // polling stopped
    backend.expectNone(POST_URL); // never a second (billable) POST by itself
    expect(button()?.textContent).toContain('Request again');
  });

  it('shows an existing review from a 200 without polling', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({
      data: job({ status: 'succeeded', review: 'Done before.' }),
    });
    await settle();
    expect(root.querySelector('blockquote')?.textContent).toContain('Done before.');
    await sleep(30);
    backend.expectNone(JOB_URL);
  });

  it('marks a review generated for an older movie version', async () => {
    await render(viewer, 4);
    button()?.click();
    (await next('POST', POST_URL)).flush({
      data: job({ status: 'succeeded', review: 'Old.', movieVersion: 3 }),
    });
    await settle();
    expect(text()).toContain('Generated for version 3; the movie is now at version 4.');
  });

  it.each([
    ['failed', 'Review generation failed after 3 attempts.'],
    ['superseded', 'The movie changed before the review was generated.'],
  ] as const)('explains a %s job', async (status, message) => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    (await next('GET', JOB_URL)).flush({ data: job({ status, attempts: 3 }) });
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain(message);
  });

  it('disables the button for Retry-After on 429', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush(
      { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
      { status: 429, statusText: 'x', headers: { 'Retry-After': '1' } },
    );
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('Try again in 1 s');
    expect(button()?.disabled).toBe(true);
    await sleep(1100);
    fixture.detectChanges();
    expect(button()?.disabled).toBe(false);
  });

  it('retries a transient GET failure and continues', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    (await next('GET', JOB_URL)).flush(null, { status: 0, statusText: '' });
    (await next('GET', JOB_URL)).flush({
      data: job({ status: 'succeeded', review: 'Recovered.' }),
    });
    await settle();
    expect(root.querySelector('blockquote')?.textContent).toContain('Recovered.');
  });

  it('stops after the configured consecutive failures and resumes by GET on "Check again"', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    for (let i = 0; i < config.maxConsecutiveErrors; i++) {
      (await next('GET', JOB_URL)).flush(
        { error: { code: 'X', message: 'x' } },
        { status: 503, statusText: 'x' },
      );
    }
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('failed 2 times in a row');
    await sleep(30);
    backend.expectNone(JOB_URL);

    [...root.querySelectorAll('button')]
      .find((b) => b.textContent?.includes('Check again'))
      ?.click();
    (await next('GET', JOB_URL)).flush({ data: job({ status: 'succeeded', review: 'Finally.' }) });
    await settle();
    expect(root.querySelector('blockquote')?.textContent).toContain('Finally.');
    backend.expectNone(POST_URL);
  });

  it('stops at once on a 404 job (not transient, no retries)', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    (await next('GET', JOB_URL)).flush(
      { error: { code: 'REVIEW_JOB_NOT_FOUND', message: 'x' } },
      { status: 404, statusText: 'x' },
    );
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('no longer exists');
    await sleep(30);
    backend.expectNone(JOB_URL);
  });

  it('gives up waiting after maxWaitMs and says the job keeps running', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    const started = Date.now();
    while (Date.now() - started < config.maxWaitMs + 100) {
      const [req] = backend.match(JOB_URL);
      // The timeout may cancel a GET between match() and flush(): that is the behavior under test.
      if (req && !req.cancelled) req.flush({ data: job({ status: 'running' }) });
      await sleep(3);
    }
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain(
      'taking longer than expected',
    );
    await sleep(30);
    backend.expectNone(JOB_URL);
  });

  it('stops polling when destroyed', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    (await next('GET', JOB_URL)).flush({ data: job({ status: 'running' }) });
    fixture.destroy();
    await sleep(50);
    backend.expectNone(JOB_URL);
  });

  it('stops polling the old job when the movie changes', async () => {
    await render(viewer);
    button()?.click();
    (await next('POST', POST_URL)).flush({ data: job() }, { status: 202, statusText: 'Accepted' });
    fixture.componentRef.setInput('movieId', '00000000-0000-4000-8000-000000000002');
    await settle();
    await sleep(50);
    backend.expectNone(JOB_URL);
    expect(text()).not.toContain('Generating');
  });
  describe('live review text (stream first, polling as fallback)', () => {
    const EVENTS_URL = '/v1/review-events/job-1';
    const frame = (event: string, data: unknown, id?: string) =>
      `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    const draft = () => root.querySelector('[data-testid="review-draft"]');

    beforeEach(() => {
      liveText = true;
    });
    afterEach(() => {
      liveText = false;
    });

    async function requested(): Promise<TestRequest> {
      await render(viewer);
      button()?.click();
      (await next('POST', POST_URL)).flush(
        { data: job() },
        { status: 202, statusText: 'Accepted' },
      );
      return next('GET', EVENTS_URL);
    }

    it('shows the draft as it streams, then the final review from `done`, without polling', async () => {
      const stream = await requested();
      let body =
        frame('attempt', { attempt: 1 }, '1-0') +
        frame('delta', { attempt: 1, text: 'A quiet,' }, '1-1');
      stream.event({ type: HttpEventType.DownloadProgress, loaded: 1, partialText: body });
      await settle();
      expect(draft()?.textContent).toContain('A quiet,');
      expect(text()).toContain('attempt 1');

      body += frame('delta', { attempt: 1, text: ' precise film.' }, '1-2');
      stream.event({ type: HttpEventType.DownloadProgress, loaded: 2, partialText: body });
      await settle();
      expect(draft()?.textContent).toContain('A quiet, precise film.');

      stream.flush(
        body +
          frame(
            'done',
            job({
              status: 'succeeded',
              attempts: 1,
              review: 'A quiet, precise film.',
              model: 'qwen3:8b',
            }),
          ),
      );
      await settle();
      expect(draft()).toBeNull();
      expect(root.querySelector('blockquote')?.textContent).toContain('A quiet, precise film.');
      expect(text()).toContain('Model: qwen3:8b');
      backend.expectNone(JOB_URL);
    });

    it('a new attempt resets the draft; late text of an older attempt is ignored', async () => {
      const stream = await requested();
      const body =
        frame('attempt', { attempt: 1 }, '1-0') +
        frame('delta', { attempt: 1, text: 'first try' }, '1-1') +
        frame('attempt', { attempt: 2 }, '2-0') +
        frame('delta', { attempt: 1, text: ' late' }, '2-1') +
        frame('delta', { attempt: 2, text: 'second' }, '2-2');
      stream.event({ type: HttpEventType.DownloadProgress, loaded: 1, partialText: body });
      await settle();

      expect(draft()?.textContent).toContain('second');
      expect(draft()?.textContent).not.toContain('first try');
      expect(draft()?.textContent).not.toContain('late');
      expect(text()).toContain('attempt 2');
      stream.flush(body + frame('done', job({ status: 'failed', attempts: 2 })));
      await settle();
    });

    it('falls back to polling when the stream fails', async () => {
      const stream = await requested();
      stream.flush(
        { error: { code: 'REVIEW_STREAM_BUSY', message: 'busy' } },
        { status: 503, statusText: 'x' },
      );

      (await next('GET', JOB_URL)).flush({ data: job({ status: 'succeeded', review: 'Polled.' }) });
      await settle();
      expect(root.querySelector('blockquote')?.textContent).toContain('Polled.');
    });

    it('says so when the job disappeared during the stream', async () => {
      const stream = await requested();
      stream.flush(
        frame('error', { code: 'REVIEW_JOB_NOT_FOUND', message: 'Review job not found' }),
      );
      await settle();

      expect(text()).toContain('no longer exists');
      backend.expectNone(JOB_URL);
    });
  });
});
