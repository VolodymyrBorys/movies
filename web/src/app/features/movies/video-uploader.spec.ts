import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { SessionUser, UploadInfo } from '../../core/api/api.types';
import { AuthStore } from '../../core/auth/auth-store';
import { admin, flushMe, httpTestingProviders, viewer } from '../../core/auth/test-helpers';
import { VideoUploader } from './video-uploader';

// The component's wiring: role gate, file checks, start → parts → complete through the real HTTP
// layer, and the 409 "another upload" flow. Part scheduling/retries: upload-runner.spec.ts.

const MOVIE_ID = '00000000-0000-4000-8000-000000000001';
const START_URL = `/v1/movies/${MOVIE_ID}/uploads`;
const ASSET = 'a0000000-0000-4000-8000-000000000001';

const info = (over: Partial<UploadInfo> = {}): UploadInfo => ({
  assetId: ASSET,
  movieId: MOVIE_ID,
  status: 'uploading',
  sizeBytes: 10,
  contentType: 'video/mp4',
  partSizeBytes: 16 * 1024 * 1024,
  partCount: 1,
  ...over,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('VideoUploader', () => {
  let fixture: ComponentFixture<VideoUploader>;
  let backend: HttpTestingController;
  let root: HTMLElement;

  async function render(user: SessionUser | null): Promise<void> {
    const session = TestBed.inject(AuthStore).ensureLoaded();
    flushMe(user);
    await session;
    fixture = TestBed.createComponent(VideoUploader);
    fixture.componentRef.setInput('movieId', MOVIE_ID);
    await settle();
    root = fixture.nativeElement as HTMLElement;
  }

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  /** Waits (real time) for the next request the async upload flow sends. */
  async function next(method: string, url: string) {
    for (let i = 0; i < 200; i++) {
      const [req] = backend.match((r) => r.method === method && r.url === url);
      if (req) return req;
      await sleep(2);
    }
    throw new Error(`no ${method} ${url}`);
  }

  function choose(file: File): void {
    const input = root.querySelector<HTMLInputElement>('input[type=file]');
    if (input === null) throw new Error('no file input');
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new Event('change'));
  }

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([]), ...httpTestingProviders()] });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it.each([
    ['anonymous', null],
    ['a viewer', viewer],
  ])('shows nothing to %s (V2-a: admin only)', async (_who, user) => {
    await render(user);
    expect(root.querySelector('input[type=file]')).toBeNull();
  });

  it('rejects a non-video file without calling the API', async () => {
    await render(admin);
    choose(new File(['x'], 'notes.txt', { type: 'text/plain' }));
    await settle();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('MP4, MOV or WebM');
    backend.expectNone(START_URL);
  });

  it('start → status → part URL → PUT to object storage → complete', async () => {
    await render(admin);
    choose(new File(['0123456789'], 'movie.mp4', { type: 'video/mp4' }));

    const start = await next('POST', START_URL);
    expect(start.request.body).toEqual({ sizeBytes: 10, contentType: 'video/mp4' });
    start.flush({ data: info() }, { status: 201, statusText: 'Created' });
    (await next('GET', `/v1/media-uploads/${ASSET}`)).flush({
      data: { ...info(), uploadedParts: [] },
    });
    const urls = await next('POST', `/v1/media-uploads/${ASSET}/part-urls`);
    expect(urls.request.body).toEqual({ partNumbers: [1] });
    const partUrl =
      'http://localhost:4200/movies-media/uploads/a/source?partNumber=1&X-Amz-Signature=s';
    urls.flush({ data: { parts: [{ partNumber: 1, url: partUrl }] } });

    const put = await next('PUT', partUrl);
    expect((put.request.body as Blob).size).toBe(10);
    put.flush('');
    (await next('POST', `/v1/media-uploads/${ASSET}/complete`)).flush({
      data: info({ status: 'uploaded' }),
    });

    await sleep(5);
    await settle();
    expect(root.textContent).toContain('Uploaded');
  });

  it('409 UPLOAD_IN_PROGRESS offers to discard the other upload (DELETE), then returns to idle', async () => {
    await render(admin);
    choose(new File(['0123456789'], 'other.mp4', { type: 'video/mp4' }));
    (await next('POST', START_URL)).flush(
      {
        error: { code: 'UPLOAD_IN_PROGRESS', message: 'another file' },
        data: info({ sizeBytes: 99 }),
      },
      { status: 409, statusText: 'Conflict' },
    );
    await sleep(5);
    await settle();

    const discard = [...root.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Discard the other upload'),
    );
    expect(discard).toBeDefined();
    discard?.click();
    (await next('DELETE', `/v1/media-uploads/${ASSET}`)).flush(null, {
      status: 204,
      statusText: 'No Content',
    });
    await sleep(5);
    await settle();
    expect(root.querySelector('input[type=file]')).not.toBeNull();
  });
});
