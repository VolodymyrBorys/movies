import type { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, throwError } from 'rxjs';
import { AuthStore } from '../auth/auth-store';
import { toApiError } from './api-error';

export const API_PREFIX = '/v1/';

/**
 * 401 on these endpoints is an answer, not an expired session: `me` → "nobody is logged in",
 * `login` → wrong credentials. Redirecting there would loop or hide the error. `board-events`:
 * the board itself is public; a session lost mid-stream only turns live updates off.
 */
const NO_REDIRECT_ON_401 = new Set([
  '/v1/auth/me',
  '/v1/auth/login',
  '/v1/auth/logout',
  '/v1/board-events',
]);

/**
 * Maps every failed /v1 call to ApiError and sends the user to /login when a session is missing
 * or expired (401). No automatic retries: writes (PATCH, review POST, RAG answer) are not
 * idempotent / are billable, and a 429 must wait for `Retry-After` — the caller decides.
 */
export const apiErrorInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith(API_PREFIX)) return next(req);

  const router = inject(Router);
  const auth = inject(AuthStore);
  return next(req).pipe(
    catchError((error: unknown) => {
      const apiError = toApiError(error);
      const path = req.url.split('?')[0] ?? req.url;
      if (apiError.status === 401 && !NO_REDIRECT_ON_401.has(path)) {
        auth.markSessionLost();
        void router.navigate(['/login'], { queryParams: { returnUrl: router.url } });
      }
      return throwError(() => apiError);
    }),
  );
};
