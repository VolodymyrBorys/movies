import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import type { MovieListItem, MoviePage } from '../../core/api/api.types';
import { httpTestingProviders } from '../../core/auth/test-helpers';
import { MovieListPage, PAGE_SIZE } from './movie-list-page';

const movie = (n: number): MovieListItem => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  title: `Movie ${n}`,
  status: 'published',
  version: 1,
});

const page = (items: MovieListItem[], nextCursor: string | null): MoviePage => ({
  data: items,
  hasMore: nextCursor !== null,
  nextCursor,
});

describe('MovieListPage', () => {
  let harness: RouterTestingHarness;
  let backend: HttpTestingController;
  let root: HTMLElement;

  function expectList(params: Record<string, string>): TestRequest {
    const req = backend.expectOne((r) => r.url === '/v1/movies');
    const actual = Object.fromEntries(
      req.request.params.keys().map((k) => [k, req.request.params.get(k)]),
    );
    expect(actual).toEqual(params);
    return req;
  }

  async function settle(): Promise<void> {
    await harness.fixture.whenStable();
    harness.detectChanges();
  }

  const titles = () =>
    [...root.querySelectorAll('li a > span.truncate')].map((el) => el.textContent?.trim());
  const button = (text: string) =>
    [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);

  async function open(url: string): Promise<void> {
    harness = await RouterTestingHarness.create();
    await harness.navigateByUrl(url);
    root = harness.routeNativeElement ?? document.createElement('div');
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'movies', component: MovieListPage }], withComponentInputBinding()),
        ...httpTestingProviders(),
      ],
    });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('loads the first page newest-first and appends the next page by cursor', async () => {
    await open('/movies');
    expectList({ limit: String(PAGE_SIZE), sort: 'desc' }).flush(page([movie(1), movie(2)], 'c1'));
    await settle();
    expect(titles()).toEqual(['Movie 1', 'Movie 2']);

    button('Load more')?.click();
    expectList({ limit: String(PAGE_SIZE), sort: 'desc', cursor: 'c1' }).flush(
      page([movie(3)], null),
    );
    await settle();
    expect(titles()).toEqual(['Movie 1', 'Movie 2', 'Movie 3']);
    expect(button('Load more')).toBeUndefined();
    expect(root.textContent).toContain('end of the list');
  });

  it('takes the sort from the URL and starts a new list when it changes', async () => {
    await open('/movies?sort=asc');
    expectList({ limit: String(PAGE_SIZE), sort: 'asc' }).flush(page([movie(1)], 'c1'));
    await settle();

    await harness.navigateByUrl('/movies');
    expectList({ limit: String(PAGE_SIZE), sort: 'desc' }).flush(page([movie(9)], null));
    await settle();
    expect(titles()).toEqual(['Movie 9']);
  });

  it('cancels the old request when the sort changes, so a late page is never mixed in', async () => {
    await open('/movies');
    const stale = expectList({ limit: String(PAGE_SIZE), sort: 'desc' });

    await harness.navigateByUrl('/movies?sort=asc');
    expect(stale.cancelled).toBe(true);
    expectList({ limit: String(PAGE_SIZE), sort: 'asc' }).flush(page([movie(5)], null));
    await settle();
    expect(titles()).toEqual(['Movie 5']);
  });

  it('shows an empty state', async () => {
    await open('/movies');
    expectList({ limit: String(PAGE_SIZE), sort: 'desc' }).flush(page([], null));
    await settle();
    expect(root.textContent).toContain('No movies yet.');
  });

  it('keeps loaded rows on a failed "load more" and retries the same cursor', async () => {
    await open('/movies');
    expectList({ limit: String(PAGE_SIZE), sort: 'desc' }).flush(page([movie(1)], 'c1'));
    await settle();

    button('Load more')?.click();
    expectList({ limit: String(PAGE_SIZE), sort: 'desc', cursor: 'c1' }).flush(
      { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'x' } },
      { status: 503, statusText: 'x' },
    );
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('service is unavailable');
    expect(titles()).toEqual(['Movie 1']);

    button('Retry')?.click();
    expectList({ limit: String(PAGE_SIZE), sort: 'desc', cursor: 'c1' }).flush(
      page([movie(2)], null),
    );
    await settle();
    expect(titles()).toEqual(['Movie 1', 'Movie 2']);
    expect(root.querySelector('[role=alert]')).toBeNull();
  });

  it('links each movie to its details page', async () => {
    await open('/movies');
    expectList({ limit: String(PAGE_SIZE), sort: 'desc' }).flush(page([movie(7)], null));
    await settle();
    expect(root.querySelector('li a')?.getAttribute('href')).toBe(`/movies/${movie(7).id}`);
  });
});
