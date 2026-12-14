import { HttpErrorResponse } from '@angular/common/http';
import { ApiError } from '../../core/api/api-error';
import type {
  PartUrl,
  UploadContentType,
  UploadInfo,
  UploadStatusInfo,
} from '../../core/api/api.types';

/**
 * V2 browser upload: parts go straight to object storage with presigned PUT URLs; the API only
 * opens, inspects and completes the multipart upload. Resumable by design — every `run()` asks the
 * server what is already stored (the same file → the same open upload) and uploads the rest:
 * pause = stop + run again later; a reload = select the same file again.
 */

export interface UploadDeps {
  start(
    movieId: string,
    file: { sizeBytes: number; contentType: UploadContentType },
  ): Promise<UploadInfo>;
  status(assetId: string): Promise<UploadStatusInfo>;
  partUrls(assetId: string, partNumbers: readonly number[]): Promise<PartUrl[]>;
  putPart(url: string, body: Blob, signal: AbortSignal): Promise<void>;
  complete(assetId: string): Promise<UploadInfo>;
  abort(assetId: string): Promise<void>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface UploadProgress {
  uploadedBytes: number;
  totalBytes: number;
  partsDone: number;
  partCount: number;
}

export interface UploadOptions {
  /** Parts in flight at once. */
  concurrency: number;
  /** Part URLs fetched per API call (they expire after 15 min: not too many ahead). */
  urlBatch: number;
  /** Attempts per part (network, 5xx, expired URL) before the run fails. */
  maxPartAttempts: number;
  baseDelayMs: number;
  /** complete → 409 UPLOAD_INCOMPLETE → upload what is missing → complete, at most this often. */
  maxCompleteRounds: number;
}

export const DEFAULT_UPLOAD_OPTIONS: UploadOptions = {
  concurrency: 4,
  urlBatch: 8,
  maxPartAttempts: 4,
  baseDelayMs: 1_000,
  maxCompleteRounds: 2,
};

/** Thrown by run() after pause()/cancel(): not a failure. */
export class UploadStopped extends Error {
  override readonly name = 'UploadStopped';
}

function httpStatus(error: unknown): number | null {
  if (error instanceof ApiError || error instanceof HttpErrorResponse) return error.status;
  return null;
}

/** Worth another attempt of the same part: network (0), timeouts, 5xx, 429, and 403 = expired URL. */
function retryablePartError(error: unknown): boolean {
  const status = httpStatus(error);
  return (
    status === 0 ||
    status === 403 ||
    status === 408 ||
    status === 429 ||
    (status !== null && status >= 500)
  );
}

function incompleteParts(error: unknown): number[] | null {
  if (!(error instanceof ApiError) || error.code !== 'UPLOAD_INCOMPLETE') return null;
  const data = error.data;
  if (typeof data !== 'object' || data === null) return null;
  const pick = (key: string): number[] => {
    const value = key in data ? (data as Record<string, unknown>)[key] : undefined;
    return Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n)) : [];
  };
  return [...pick('missingParts'), ...pick('badParts')];
}

export class UploadRunner {
  private readonly deps: UploadDeps;
  private readonly options: UploadOptions;
  private controller = new AbortController();
  private cancelled = false;
  /** Set once the server returned the upload: cancel() aborts it there too. */
  assetId: string | null = null;

  constructor(deps: UploadDeps, options: Partial<UploadOptions> = {}) {
    this.deps = deps;
    this.options = { ...DEFAULT_UPLOAD_OPTIONS, ...options };
  }

  /** Stop after the parts in flight are dropped; the server keeps what was stored. */
  pause(): void {
    this.controller.abort();
  }

  /** Stop and abort the upload on the server (idempotent). */
  async cancel(): Promise<void> {
    this.cancelled = true;
    this.controller.abort();
    if (this.assetId !== null) await this.deps.abort(this.assetId);
  }

  async run(
    movieId: string,
    file: Blob,
    contentType: UploadContentType,
    onProgress: (progress: UploadProgress) => void,
  ): Promise<UploadInfo> {
    if (this.cancelled) throw new UploadStopped('cancelled');
    this.controller = new AbortController();
    const signal = this.controller.signal;

    const upload = await this.deps.start(movieId, { sizeBytes: file.size, contentType });
    this.assetId = upload.assetId;
    if (upload.status === 'uploaded') return upload;

    const status = await this.deps.status(upload.assetId);
    const stored = new Map(status.uploadedParts.map((p) => [p.partNumber, p.sizeBytes]));
    const progress: UploadProgress = {
      uploadedBytes: [...stored.values()].reduce((a, b) => a + b, 0),
      totalBytes: upload.sizeBytes,
      partsDone: stored.size,
      partCount: upload.partCount,
    };
    onProgress({ ...progress });

    let todo = range(1, upload.partCount).filter((n) => !stored.has(n));
    for (let round = 0; ; round++) {
      await this.uploadParts(upload, file, todo, signal, (bytes) => {
        progress.uploadedBytes += bytes;
        progress.partsDone += 1;
        onProgress({ ...progress });
      });
      try {
        return await this.deps.complete(upload.assetId);
      } catch (error) {
        const again = incompleteParts(error);
        if (again === null || again.length === 0 || round + 1 >= this.options.maxCompleteRounds)
          throw error;
        todo = again; // the server says these are missing or wrong: upload them again
      }
    }
  }

  private async uploadParts(
    upload: UploadInfo,
    file: Blob,
    parts: readonly number[],
    signal: AbortSignal,
    onPartDone: (bytes: number) => void,
  ): Promise<void> {
    const queue = [...parts];
    const urls = new Map<number, string>();

    const urlFor = async (partNumber: number, fresh: boolean): Promise<string> => {
      const known = urls.get(partNumber);
      if (known !== undefined && !fresh) return known;
      // This part plus the next ones still queued, in one call.
      const batch = [partNumber, ...queue.filter((n) => !urls.has(n))].slice(
        0,
        this.options.urlBatch,
      );
      for (const part of await this.deps.partUrls(upload.assetId, batch))
        urls.set(part.partNumber, part.url);
      const url = urls.get(partNumber);
      if (url === undefined) throw new Error(`no URL for part ${partNumber}`);
      return url;
    };

    const uploadOne = async (partNumber: number): Promise<void> => {
      const start = (partNumber - 1) * upload.partSizeBytes;
      const body = file.slice(start, Math.min(start + upload.partSizeBytes, file.size));
      for (let attempt = 1; ; attempt++) {
        if (signal.aborted) throw new UploadStopped('paused');
        try {
          // After a 403 the URL has expired (or was bad): ask for a fresh one.
          await this.deps.putPart(await urlFor(partNumber, attempt > 1), body, signal);
          onPartDone(body.size);
          return;
        } catch (error) {
          if (signal.aborted) throw new UploadStopped('paused');
          if (!retryablePartError(error) || attempt >= this.options.maxPartAttempts) throw error;
          // Safe to retry: a part PUT overwrites the same part number (idempotent).
          const delay = this.options.baseDelayMs * 2 ** (attempt - 1);
          await this.deps.sleep(Math.round(delay * (0.8 + 0.4 * Math.random())), signal);
        }
      }
    };

    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        await uploadOne(next);
      }
    };
    const workers = Array.from(
      { length: Math.min(this.options.concurrency, queue.length) },
      worker,
    );
    try {
      await Promise.all(workers);
    } catch (error) {
      // One part failed for good: stop the others too (their bytes are kept on the server).
      this.controller.abort();
      throw error;
    }
  }
}

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
}
