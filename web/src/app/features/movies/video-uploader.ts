import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { firstValueFrom, type Observable } from 'rxjs';
import { ApiError } from '../../core/api/api-error';
import {
  MAX_UPLOAD_BYTES,
  UPLOAD_CONTENT_TYPES,
  type UploadContentType,
} from '../../core/api/api.types';
import { MediaUploadsApi } from '../../core/api/media-uploads-api';
import { AuthStore } from '../../core/auth/auth-store';
import { UploadRunner, UploadStopped, type UploadDeps, type UploadProgress } from './upload-runner';

type UploaderState =
  | { kind: 'idle' }
  | { kind: 'uploading'; progress: UploadProgress | null }
  | { kind: 'paused'; progress: UploadProgress | null }
  | { kind: 'done' }
  | { kind: 'conflict'; assetId: string | null }
  /** canResume: the runner is kept — Resume continues from what the server already stored. */
  | { kind: 'error'; message: string; canResume: boolean };

/** Resolves/rejects with the observable; unsubscribing on abort cancels the HTTP request. */
function untilAborted<T>(source: Observable<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      subscription.unsubscribe();
      reject(new DOMException('aborted', 'AbortError'));
    };
    const subscription = source.subscribe({
      next: (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error: (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * V2 upload of a movie's source video (admin). The file goes from the browser straight to object
 * storage in 16 MiB parts; the API never sees the bytes. Resumable: pause/resume, and after a
 * reload selecting the same file again continues where the server says it stopped.
 */
@Component({
  selector: 'app-video-uploader',
  templateUrl: './video-uploader.html',
})
export class VideoUploader {
  private readonly api = inject(MediaUploadsApi);
  private readonly auth = inject(AuthStore);

  readonly movieId = input.required<string>();

  protected readonly canUpload = computed(() => this.auth.hasRole('admin'));
  protected readonly state = signal<UploaderState>({ kind: 'idle' });
  protected readonly accept = UPLOAD_CONTENT_TYPES.join(',');
  protected readonly percent = computed(() => {
    const s = this.state();
    if ((s.kind !== 'uploading' && s.kind !== 'paused') || s.progress === null) return 0;
    return Math.floor((s.progress.uploadedBytes / s.progress.totalBytes) * 100);
  });

  private runner: UploadRunner | null = null;
  private file: File | null = null;
  private contentType: UploadContentType | null = null;

  private readonly deps: UploadDeps = {
    start: (movieId, file) => firstValueFrom(this.api.start(movieId, file)),
    status: (assetId) => firstValueFrom(this.api.status(assetId)),
    partUrls: (assetId, numbers) => firstValueFrom(this.api.partUrls(assetId, numbers)),
    putPart: (url, body, signal) => untilAborted(this.api.putPart(url, body), signal),
    complete: (assetId) => firstValueFrom(this.api.complete(assetId)),
    abort: (assetId) => firstValueFrom(this.api.abort(assetId)),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('aborted', 'AbortError'));
          },
          { once: true },
        );
      }),
  };

  constructor() {
    // Closing the tab mid-upload loses only the parts in flight, but warn anyway.
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (this.state().kind === 'uploading') event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      this.runner?.pause();
    });
  }

  protected onFileSelected(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = ''; // the same file can be selected again (resume after an error)
    if (file === undefined) return;
    const type = UPLOAD_CONTENT_TYPES.find((t) => t === file.type);
    if (type === undefined) {
      this.state.set({
        kind: 'error',
        message: 'Choose an MP4, MOV or WebM video.',
        canResume: false,
      });
      return;
    }
    if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) {
      this.state.set({
        kind: 'error',
        message: 'The file must be between 1 byte and 2 GiB.',
        canResume: false,
      });
      return;
    }
    this.file = file;
    this.contentType = type;
    this.runner = new UploadRunner(this.deps);
    void this.run();
  }

  protected pause(): void {
    this.runner?.pause();
  }

  protected resume(): void {
    if (this.runner !== null) void this.run();
  }

  protected async cancel(): Promise<void> {
    const runner = this.runner;
    this.runner = null;
    try {
      await runner?.cancel();
      this.state.set({ kind: 'idle' });
    } catch (error) {
      this.state.set({ kind: 'error', message: describe(error), canResume: false });
    }
  }

  /** 409 UPLOAD_IN_PROGRESS: drop the other open upload of this movie, then start over. */
  protected async discardOther(assetId: string): Promise<void> {
    try {
      await firstValueFrom(this.api.abort(assetId));
      this.state.set({ kind: 'idle' });
    } catch (error) {
      this.state.set({ kind: 'error', message: describe(error), canResume: false });
    }
  }

  private async run(): Promise<void> {
    const runner = this.runner;
    if (runner === null || this.file === null || this.contentType === null) return;
    const previous = this.state();
    const progress = previous.kind === 'paused' ? previous.progress : null;
    this.state.set({ kind: 'uploading', progress });
    try {
      await runner.run(this.movieId(), this.file, this.contentType, (p) =>
        this.state.set({ kind: 'uploading', progress: p }),
      );
      this.runner = null;
      this.state.set({ kind: 'done' });
    } catch (error) {
      if (this.runner !== runner) return; // cancelled meanwhile
      const now = this.state();
      const last = now.kind === 'uploading' ? now.progress : null;
      if (error instanceof UploadStopped) {
        this.state.set({ kind: 'paused', progress: last });
      } else if (error instanceof ApiError && error.code === 'UPLOAD_IN_PROGRESS') {
        this.runner = null;
        this.state.set({ kind: 'conflict', assetId: otherAssetId(error.data) });
      } else {
        // Parts already stored stay on the server: Resume continues from there.
        this.state.set({ kind: 'error', message: describe(error), canResume: true });
      }
    }
  }

  protected mib(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(1);
  }
}

function otherAssetId(data: unknown): string | null {
  if (typeof data !== 'object' || data === null || !('assetId' in data)) return null;
  return typeof data.assetId === 'string' ? data.assetId : null;
}

function describe(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'MEDIA_UPLOAD_NOT_CONFIGURED':
        return 'Uploads are not configured on the server.';
      case 'MEDIA_STORAGE_UNAVAILABLE':
        return 'Object storage is unavailable.';
      case 'UPLOAD_LOST':
        return 'The upload expired on the server. Select the file again to start over.';
      case 'MOVIE_NOT_FOUND':
        return 'This movie no longer exists.';
      default:
        return error.status === 0 ? 'The server could not be reached.' : error.message;
    }
  }
  return 'The upload failed.';
}
