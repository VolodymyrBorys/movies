import { Component, input } from '@angular/core';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import type { MovieDetails } from '../../core/api/api.types';
import { httpTestingProviders } from '../../core/auth/test-helpers';
import { MovieDetailsPage } from './movie-details-page';
import { VideoPlayer } from './video-player';

/**
 * The page's own behaviour only: the player (and its GET …/progress for a signed-in user) has its
 * own spec (video-player.spec.ts).
 */
@Component({ selector: 'app-video-player', template: '' })
class VideoPlayerStub {
  readonly movieId = input.required<string>();
}

const movie: MovieDetails = {
  id: '00000000-0000-4000-8000-000000000001',
  title: 'Arrival',
  description: null,
  release_year: 2016,
  duration_minutes: 116,
  created_at: '2026-11-19T10:00:00.123456Z',
  status: 'draft',
  version: 3,
};

describe('MovieDetailsPage', () => {
  let harness: RouterTestingHarness;
  let backend: HttpTestingController;

  async function open(id: string): Promise<HTMLElement> {
    harness = await RouterTestingHarness.create();
    await harness.navigateByUrl(`/movies/${id}`);
    return harness.routeNativeElement ?? document.createElement('div');
  }

  async function settle(): Promise<void> {
    await harness.fixture.whenStable();
    harness.detectChanges();
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          [{ path: 'movies/:id', component: MovieDetailsPage }],
          withComponentInputBinding(),
        ),
        ...httpTestingProviders(),
      ],
    });
    TestBed.overrideComponent(MovieDetailsPage, {
      remove: { imports: [VideoPlayer] },
      add: { imports: [VideoPlayerStub] },
    });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('renders the movie; the raw timestamp stays in <time datetime>', async () => {
    const root = await open(movie.id);
    backend
      .expectOne(`/v1/movies/${movie.id}`)
      .flush({ data: movie }, { headers: { ETag: '"3"' } });
    await settle();
    expect(root.querySelector('h1')?.textContent).toContain('Arrival');
    expect(root.textContent).toContain('116 min');
    expect(root.textContent).toContain('No description.');
    expect(root.querySelector('time')?.getAttribute('datetime')).toBe(movie.created_at);
  });

  it.each([404, 400])('shows "not found" for HTTP %i', async (status) => {
    const root = await open('nope');
    backend
      .expectOne('/v1/movies/nope')
      .flush({ error: { code: 'X', message: 'x' } }, { status, statusText: 'x' });
    await settle();
    expect(root.textContent).toContain('Movie not found');
  });

  it('offers a retry when the service is unavailable', async () => {
    const root = await open(movie.id);
    backend.expectOne(`/v1/movies/${movie.id}`).flush(null, { status: 0, statusText: '' });
    await settle();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('service is unavailable');

    root.querySelector('button')?.click();
    backend.expectOne(`/v1/movies/${movie.id}`).flush({ data: movie });
    await settle();
    expect(root.querySelector('h1')?.textContent).toContain('Arrival');
  });

  it('reloads when the route id changes within the same component', async () => {
    await open(movie.id);
    const first = backend.expectOne(`/v1/movies/${movie.id}`);
    const other = { ...movie, id: '00000000-0000-4000-8000-000000000002', title: 'Dune' };
    await harness.navigateByUrl(`/movies/${other.id}`);
    expect(first.cancelled).toBe(true);
    backend.expectOne(`/v1/movies/${other.id}`).flush({ data: other });
    await settle();
    expect(harness.routeNativeElement?.querySelector('h1')?.textContent).toContain('Dune');
  });
});
