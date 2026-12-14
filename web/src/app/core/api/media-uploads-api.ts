import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { map, type Observable } from 'rxjs';
import type { PartUrl, UploadContentType, UploadInfo, UploadStatusInfo } from './api.types';

/**
 * V2 video uploads (admin). The API only opens/inspects/completes multipart uploads; the part
 * bytes go from the browser straight to object storage (`putPart`, presigned URL on this origin).
 */
@Injectable({ providedIn: 'root' })
export class MediaUploadsApi {
  private readonly http = inject(HttpClient);

  /** 201 new / 200 the open upload of the same file (resume); 409 UPLOAD_IN_PROGRESS otherwise. */
  start(
    movieId: string,
    file: { sizeBytes: number; contentType: UploadContentType },
  ): Observable<UploadInfo> {
    return this.http
      .post<{ data: UploadInfo }>(`/v1/movies/${encodeURIComponent(movieId)}/uploads`, file)
      .pipe(map((body) => body.data));
  }

  status(assetId: string): Observable<UploadStatusInfo> {
    return this.http
      .get<{ data: UploadStatusInfo }>(`/v1/media-uploads/${encodeURIComponent(assetId)}`)
      .pipe(map((body) => body.data));
  }

  partUrls(assetId: string, partNumbers: readonly number[]): Observable<PartUrl[]> {
    return this.http
      .post<{ data: { parts: PartUrl[] } }>(
        `/v1/media-uploads/${encodeURIComponent(assetId)}/part-urls`,
        { partNumbers },
      )
      .pipe(map((body) => body.data.parts));
  }

  /** 409 UPLOAD_INCOMPLETE carries `{missingParts, badParts}` in ApiError.data. */
  complete(assetId: string): Observable<UploadInfo> {
    return this.http
      .post<{ data: UploadInfo }>(`/v1/media-uploads/${encodeURIComponent(assetId)}/complete`, null)
      .pipe(map((body) => body.data));
  }

  abort(assetId: string): Observable<void> {
    return this.http
      .delete(`/v1/media-uploads/${encodeURIComponent(assetId)}`)
      .pipe(map(() => undefined));
  }

  /**
   * PUT one part to object storage. Not a /v1 call: the error interceptor does not touch it (a
   * 403 here is an expired/invalid part URL, not a lost session). Same origin → no CORS.
   */
  putPart(url: string, body: Blob): Observable<void> {
    return this.http.put(url, body, { responseType: 'text' }).pipe(map(() => undefined));
  }
}
