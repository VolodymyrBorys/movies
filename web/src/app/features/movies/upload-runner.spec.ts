import { HttpErrorResponse } from '@angular/common/http';
import { ApiError } from '../../core/api/api-error';
import type { UploadInfo, UploadStatusInfo } from '../../core/api/api.types';
import { UploadRunner, UploadStopped, type UploadDeps, type UploadProgress } from './upload-runner';

const PART = 4; // tiny parts: the runner only slices, the server decides sizes
const info = (over: Partial<UploadInfo> = {}): UploadInfo => ({
  assetId: 'asset-1',
  movieId: 'movie-1',
  status: 'uploading',
  sizeBytes: 10,
  contentType: 'video/mp4',
  partSizeBytes: PART,
  partCount: 3, // 4 + 4 + 2
  ...over,
});

function deps(stored: number[] = []) {
  const put: { partNumber: number; size: number }[] = [];
  const d = {
    start: vi.fn<UploadDeps['start']>(() => Promise.resolve(info())),
    status: vi.fn<UploadDeps['status']>(() =>
      Promise.resolve<UploadStatusInfo>({
        ...info(),
        uploadedParts: stored.map((partNumber) => ({ partNumber, sizeBytes: PART })),
      }),
    ),
    partUrls: vi.fn<UploadDeps['partUrls']>((_id, numbers) =>
      Promise.resolve(
        numbers.map((n) => ({ partNumber: n, url: `/movies-media/uploads/x?partNumber=${n}` })),
      ),
    ),
    putPart: vi.fn<UploadDeps['putPart']>((url, body) => {
      put.push({
        partNumber: Number(new URL(url, 'http://h').searchParams.get('partNumber')),
        size: body.size,
      });
      return Promise.resolve();
    }),
    complete: vi.fn<UploadDeps['complete']>(() => Promise.resolve(info({ status: 'uploaded' }))),
    abort: vi.fn<UploadDeps['abort']>(() => Promise.resolve()),
    sleep: vi.fn<UploadDeps['sleep']>(() => Promise.resolve()),
  };
  return { d, put };
}

const file = new Blob(['0123456789'], { type: 'video/mp4' });

describe('UploadRunner', () => {
  it('uploads every part (last one shorter) and completes', async () => {
    const { d, put } = deps();
    const progress: UploadProgress[] = [];

    const result = await new UploadRunner(d).run('movie-1', file, 'video/mp4', (p) =>
      progress.push(p),
    );

    expect(result.status).toBe('uploaded');
    expect(d.start).toHaveBeenCalledWith('movie-1', { sizeBytes: 10, contentType: 'video/mp4' });
    expect(put.sort((a, b) => a.partNumber - b.partNumber)).toEqual([
      { partNumber: 1, size: 4 },
      { partNumber: 2, size: 4 },
      { partNumber: 3, size: 2 },
    ]);
    expect(progress.at(-1)).toEqual({
      uploadedBytes: 10,
      totalBytes: 10,
      partsDone: 3,
      partCount: 3,
    });
    expect(d.complete).toHaveBeenCalledTimes(1);
  });

  it('resumes: skips the parts the server already has', async () => {
    const { d, put } = deps([1, 3]);
    const progress: UploadProgress[] = [];

    await new UploadRunner(d).run('movie-1', file, 'video/mp4', (p) => progress.push(p));

    expect(put.map((p) => p.partNumber)).toEqual([2]);
    expect(progress[0]).toMatchObject({ uploadedBytes: 8, partsDone: 2 });
  });

  it('fetches URLs in batches, not one call per part', async () => {
    const { d } = deps();
    await new UploadRunner(d, { concurrency: 1, urlBatch: 8 }).run(
      'movie-1',
      file,
      'video/mp4',
      () => undefined,
    );
    expect(d.partUrls).toHaveBeenCalledTimes(1);
    expect(d.partUrls).toHaveBeenCalledWith('asset-1', [1, 2, 3]);
  });

  it('retries a part after a network error and after 403 with a fresh URL', async () => {
    const { d } = deps();
    d.putPart
      .mockRejectedValueOnce(new HttpErrorResponse({ status: 0 }))
      .mockRejectedValueOnce(new HttpErrorResponse({ status: 403 }));

    await new UploadRunner(d, { concurrency: 1 }).run(
      'movie-1',
      file,
      'video/mp4',
      () => undefined,
    );

    expect(d.putPart).toHaveBeenCalledTimes(5); // part 1 three times, parts 2 and 3 once
    expect(d.partUrls.mock.calls.length).toBeGreaterThanOrEqual(2); // fresh URL after the failure
    expect(d.sleep).toHaveBeenCalledTimes(2);
  });

  it('gives up after maxPartAttempts and does not complete', async () => {
    const { d } = deps();
    d.putPart.mockRejectedValue(new HttpErrorResponse({ status: 503 }));

    await expect(
      new UploadRunner(d, { concurrency: 1, maxPartAttempts: 3 }).run(
        'movie-1',
        file,
        'video/mp4',
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(HttpErrorResponse);
    expect(d.putPart).toHaveBeenCalledTimes(3);
    expect(d.complete).not.toHaveBeenCalled();
  });

  it('does not retry a definite failure (400)', async () => {
    const { d } = deps();
    d.putPart.mockRejectedValue(new HttpErrorResponse({ status: 400 }));
    await expect(
      new UploadRunner(d, { concurrency: 1 }).run('movie-1', file, 'video/mp4', () => undefined),
    ).rejects.toBeInstanceOf(HttpErrorResponse);
    expect(d.putPart).toHaveBeenCalledTimes(1);
  });

  it('409 UPLOAD_INCOMPLETE: uploads the parts the server names, then completes', async () => {
    const { d, put } = deps();
    d.complete
      .mockRejectedValueOnce(
        new ApiError(409, 'UPLOAD_INCOMPLETE', 'missing', null, {
          missingParts: [2],
          badParts: [],
        }),
      )
      .mockResolvedValueOnce(info({ status: 'uploaded' }));

    await new UploadRunner(d, { concurrency: 1 }).run(
      'movie-1',
      file,
      'video/mp4',
      () => undefined,
    );

    expect(put.map((p) => p.partNumber)).toEqual([1, 2, 3, 2]);
    expect(d.complete).toHaveBeenCalledTimes(2);
  });

  it('an already uploaded file (same file again) returns at once', async () => {
    const { d } = deps();
    d.start.mockResolvedValue(info({ status: 'uploaded' }));
    await new UploadRunner(d).run('movie-1', file, 'video/mp4', () => undefined);
    expect(d.putPart).not.toHaveBeenCalled();
  });

  it('pause stops the run with UploadStopped; cancel also aborts on the server', async () => {
    const { d } = deps();
    const runner = new UploadRunner(d, { concurrency: 1 });
    d.putPart.mockImplementation((_url, _body, signal) => {
      runner.pause();
      return signal.aborted
        ? Promise.reject(new DOMException('aborted', 'AbortError'))
        : Promise.resolve();
    });

    await expect(runner.run('movie-1', file, 'video/mp4', () => undefined)).rejects.toBeInstanceOf(
      UploadStopped,
    );
    expect(d.complete).not.toHaveBeenCalled();

    await runner.cancel();
    expect(d.abort).toHaveBeenCalledWith('asset-1');
  });
});
