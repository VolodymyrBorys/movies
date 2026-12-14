import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject, concat, of } from 'rxjs';
import type { MovieListItem, MoviePage, MovieStatus, SessionUser } from '../../core/api/api.types';
import { BoardEventsApi, type BoardLiveEvent } from '../../core/api/board-events-api';
import { AuthStore } from '../../core/auth/auth-store';
import { admin, flushMe, httpTestingProviders, viewer } from '../../core/auth/test-helpers';
import { BOARD_PAGE_SIZE, MovieBoard } from './movie-board';
import { SAVE_RETRY_CONFIG, type SaveRetryConfig } from './save-retry';

// Real timers with tiny delays (fake timers stall zoneless `whenStable`).
let retryConfig: SaveRetryConfig = { retries: 0, baseDelayMs: 1, maxDelayMs: 5 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const card = (n: number, status: MovieStatus, version = 1): MovieListItem => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  title: `Movie ${n}`,
  status,
  version,
});
const page = (items: MovieListItem[], nextCursor: string | null = null): MoviePage => ({
  data: items,
  hasMore: nextCursor !== null,
  nextCursor,
});

/** The fields of CdkDragDrop that MovieBoard reads. */
interface FakeDrop {
  item: { data: MovieListItem };
  previousContainer: { data: MovieStatus };
  container: { data: MovieStatus };
  previousIndex: number;
  currentIndex: number;
}

describe('MovieBoard', () => {
  let fixture: ComponentFixture<MovieBoard>;
  // Fake live stream: `ready` at once (the columns load right away, as without live updates),
  // then whatever a test pushes.
  let liveEvents: Subject<BoardLiveEvent>;
  let streamCalls: number;
  let backend: HttpTestingController;
  let root: HTMLElement;

  const d1 = card(1, 'draft');
  const d2 = card(2, 'draft');
  const d3 = card(3, 'draft');
  const p1 = card(11, 'published', 4);

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  function expectColumn(status: MovieStatus, cursor?: string): TestRequest {
    const req = backend.expectOne(
      (r) =>
        r.method === 'GET' &&
        r.url === '/v1/movies' &&
        r.params.get('status') === status &&
        r.params.get('cursor') === (cursor ?? null),
    );
    expect(req.request.params.get('sort')).toBe('rank');
    expect(req.request.params.get('limit')).toBe(String(BOARD_PAGE_SIZE));
    return req;
  }

  async function flushBoard(
    columns: Partial<Record<MovieStatus, MoviePage>> = {
      draft: page([d1, d2, d3]),
      published: page([p1]),
      archived: page([]),
    },
  ): Promise<void> {
    for (const status of ['draft', 'published', 'archived'] as const) {
      expectColumn(status).flush(columns[status] ?? page([]));
    }
    await settle();
  }

  async function open(user: SessionUser | null): Promise<void> {
    const session = TestBed.inject(AuthStore).ensureLoaded();
    flushMe(user);
    await session;
    fixture = TestBed.createComponent(MovieBoard);
    root = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await flushBoard();
  }

  const titles = (status: MovieStatus) =>
    [...root.querySelectorAll(`section[aria-label="${status} column"] li a`)].map((a) =>
      a.textContent?.trim(),
    );
  const select = (title: string) =>
    root.querySelector<HTMLSelectElement>(`select[aria-label="Move ${title}"]`);
  const choose = (title: string, value: string) => {
    const element = select(title);
    if (!element) throw new Error(`select for ${title} missing`);
    element.value = value;
    element.dispatchEvent(new Event('change'));
  };
  const drop = (event: FakeDrop) =>
    (fixture.componentInstance as unknown as { drop(e: FakeDrop): void }).drop(event);
  const expectPatch = (id: string): TestRequest =>
    backend.expectOne((r) => r.method === 'PATCH' && r.url === `/v1/movies/${id}`);
  const alertText = () => root.querySelector('[role=alert]')?.textContent ?? '';
  const button = (text: string) =>
    [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);

  beforeEach(() => {
    retryConfig = { retries: 0, baseDelayMs: 1, maxDelayMs: 5 };
    liveEvents = new Subject<BoardLiveEvent>();
    streamCalls = 0;
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        ...httpTestingProviders(),
        { provide: SAVE_RETRY_CONFIG, useFactory: () => retryConfig },
        {
          provide: BoardEventsApi,
          useValue: {
            stream: () => {
              streamCalls += 1;
              return concat(of<BoardLiveEvent>({ type: 'ready' }), liveEvents);
            },
          },
        },
      ],
    });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('loads one column per status in board order', async () => {
    await open(viewer);

    expect(titles('draft')).toEqual(['Movie 1', 'Movie 2', 'Movie 3']);
    expect(titles('published')).toEqual(['Movie 11']);
    expect(root.textContent).toContain('No movies');
  });

  it('pages one column by its own cursor', async () => {
    const session = TestBed.inject(AuthStore).ensureLoaded();
    flushMe(viewer);
    await session;
    fixture = TestBed.createComponent(MovieBoard);
    root = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await flushBoard({ draft: page([d1], 'c1') });

    button('Load more')?.click();
    expectColumn('draft', 'c1').flush(page([d2]));
    await settle();

    expect(titles('draft')).toEqual(['Movie 1', 'Movie 2']);
    expect(button('Load more')).toBeUndefined();
  });

  it('viewers see the board without move controls (the API would answer 403)', async () => {
    await open(viewer);

    expect(select('Movie 1')).toBeNull();
    expect(root.querySelector('ul.cdk-drop-list-disabled')).not.toBeNull();
  });

  it('a drop sends the new neighbours, If-Match and an Idempotency-Key; the card moves at once', async () => {
    await open(admin);

    // Movie 3 dragged between Movie 1 and Movie 2.
    drop({
      item: { data: d3 },
      previousContainer: { data: 'draft' },
      container: { data: 'draft' },
      previousIndex: 2,
      currentIndex: 1,
    });
    await settle();

    expect(titles('draft')).toEqual(['Movie 1', 'Movie 3', 'Movie 2']);
    const req = expectPatch(d3.id);
    expect(req.request.body).toEqual({
      status: 'draft',
      position: { aboveId: d1.id, belowId: d2.id },
    });
    expect(req.request.headers.get('If-Match')).toBe('"1"');
    expect(req.request.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(select('Movie 1')?.disabled).toBe(true); // one move at a time

    req.flush({ data: { id: d3.id, status: 'draft', version: 2 } }, { headers: { ETag: '"2"' } });
    await settle();
    expect(select('Movie 1')?.disabled).toBe(false);

    // The next move of the same card is based on the confirmed version.
    choose('Movie 3', 'up');
    const next = expectPatch(d3.id);
    expect(next.request.headers.get('If-Match')).toBe('"2"');
    expect(next.request.body).toEqual({
      status: 'draft',
      position: { aboveId: null, belowId: d1.id },
    });
    next.flush({ data: { id: d3.id, status: 'draft', version: 3 } });
    await settle();
  });

  it('"Move to" puts the card on top of another column (keyboard alternative)', async () => {
    await open(admin);

    choose('Movie 2', 'to:published');
    await settle();

    expect(titles('draft')).toEqual(['Movie 1', 'Movie 3']);
    expect(titles('published')).toEqual(['Movie 2', 'Movie 11']);
    const req = expectPatch(d2.id);
    expect(req.request.body).toEqual({
      status: 'published',
      position: { aboveId: null, belowId: p1.id },
    });
    req.flush({ data: { id: d2.id, status: 'published', version: 2 } });
    await settle();
  });

  it('a drop below the last loaded card names only the card above it', async () => {
    await open(admin);

    drop({
      item: { data: d1 },
      previousContainer: { data: 'draft' },
      container: { data: 'published' },
      previousIndex: 0,
      currentIndex: 1,
    });
    const req = expectPatch(d1.id);
    expect(req.request.body).toEqual({
      status: 'published',
      position: { aboveId: p1.id, belowId: null },
    });
    req.flush({ data: { id: d1.id, status: 'published', version: 2 } });
    await settle();
  });

  it.each([
    ['POSITION_CONFLICT', 409, 'The board changed in the meantime'],
    ['PRECONDITION_FAILED', 412, 'was changed by someone else'],
  ])('%s: tells the user and reloads the board from the server', async (code, status, text) => {
    await open(admin);

    choose('Movie 3', 'up');
    expectPatch(d3.id).flush({ error: { code, message: 'x' } }, { status, statusText: 'x' });
    await settle();

    expect(alertText()).toContain(text);
    await flushBoard({ draft: page([d1, d2, d3]) });
    expect(titles('draft')).toEqual(['Movie 1', 'Movie 2', 'Movie 3']);
    expect(button('Retry')).toBeUndefined(); // a definite answer is not offered again
  });

  it('an unknown outcome is retried with the same key, then offered as "Retry"', async () => {
    retryConfig = { retries: 1, baseDelayMs: 1, maxDelayMs: 5 };
    await open(admin);

    choose('Movie 2', 'up');
    const first = expectPatch(d2.id);
    const key = first.request.headers.get('Idempotency-Key');
    first.error(new ProgressEvent('error'));
    await sleep(20);
    const second = expectPatch(d2.id);
    expect(second.request.headers.get('Idempotency-Key')).toBe(key);
    second.flush({ error: { code: 'X', message: 'x' } }, { status: 503, statusText: 'x' });
    await settle();

    expect(alertText()).toContain('may not be saved');
    expect(select('Movie 1')?.disabled).toBe(true); // nothing moves while the outcome is unknown
    expect(titles('draft')).toEqual(['Movie 2', 'Movie 1', 'Movie 3']);

    button('Retry')?.click();
    const retried = expectPatch(d2.id);
    expect(retried.request.headers.get('Idempotency-Key')).toBe(key);
    expect(retried.request.body).toEqual({
      status: 'draft',
      position: { aboveId: null, belowId: d1.id },
    });
    retried.flush(
      { data: { id: d2.id, status: 'draft', version: 2 } },
      { headers: { 'Idempotent-Replayed': 'true' } },
    );
    await settle();
    expect(root.querySelector('[role=alert]')).toBeNull();
    expect(select('Movie 1')?.disabled).toBe(false);
  });

  it('"Reload board" drops an unknown outcome and shows the server state', async () => {
    await open(admin);

    choose('Movie 2', 'up');
    expectPatch(d2.id).error(new ProgressEvent('error'));
    await settle();

    button('Reload board')?.click();
    await flushBoard();
    expect(button('Retry')).toBeUndefined();
    expect(titles('draft')).toEqual(['Movie 1', 'Movie 2', 'Movie 3']);
  });

  describe('live updates (B5)', () => {
    const liveText = () =>
      root.querySelector('[data-testid=board-live]')?.textContent?.trim() ?? '';

    it('signed-in users get the live stream; anonymous visitors a static board', async () => {
      await open(viewer);
      expect(streamCalls).toBe(1);
      expect(liveText()).toContain('Live');
    });

    it('anonymous: no stream, no indicator', async () => {
      await open(null);
      expect(streamCalls).toBe(0);
      expect(liveText()).toBe('');
    });

    it("someone else's move: the card goes to its column at its rank place", async () => {
      await open(viewer);

      liveEvents.next({
        type: 'upsert',
        card: { ...d2, status: 'published', rank: '-1', version: 2 },
      });
      await settle();

      expect(titles('draft')).toEqual(['Movie 1', 'Movie 3']);
      expect(titles('published')).toEqual(['Movie 2', 'Movie 11']);
    });

    it('a deleted movie disappears; a stale snapshot is ignored', async () => {
      await open(viewer);

      liveEvents.next({ type: 'upsert', card: { ...p1, rank: '1', version: 3 } }); // shown: version 4
      liveEvents.next({ type: 'removed', id: d1.id });
      await settle();

      expect(titles('draft')).toEqual(['Movie 2', 'Movie 3']);
      expect(titles('published')).toEqual(['Movie 11']);
    });

    it('events wait while a move is saving, then apply', async () => {
      await open(admin);

      choose('Movie 3', 'up');
      liveEvents.next({
        type: 'upsert',
        card: { ...d1, status: 'archived', rank: '1', version: 2 },
      });
      await settle();
      expect(titles('archived')).toEqual([]); // queued

      expectPatch(d3.id).flush({ data: { id: d3.id, status: 'draft', version: 2 } });
      await settle();
      expect(titles('archived')).toEqual(['Movie 1']);
      expect(titles('draft')).toEqual(['Movie 3', 'Movie 2']);
    });

    it('`reset`: the next `ready` reloads the columns', async () => {
      await open(viewer);

      liveEvents.next({ type: 'reset' });
      liveEvents.next({ type: 'ready' });
      await flushBoard({ draft: page([d3]) });

      expect(titles('draft')).toEqual(['Movie 3']);
    });

    it('a dropped stream shows "Reconnecting…"; the next ready does not reload', async () => {
      await open(viewer);

      liveEvents.next({ type: 'disconnected' });
      await settle();
      expect(liveText()).toContain('Reconnecting');

      liveEvents.next({ type: 'ready' }); // resumed with Last-Event-ID: nothing to reload
      await settle();
      expect(liveText()).toContain('Live');
    });
  });
});
