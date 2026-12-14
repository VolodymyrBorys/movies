import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { catchError, map, of, throwError, type Observable } from 'rxjs';
import { ApiError } from './api-error';
import type { AuthUserResponse, MeResponse, SessionUser } from './api.types';

/**
 * /v1/auth/*. The session is the HttpOnly cookie `__Host-sid`: the browser stores and sends it
 * (same origin), this service never sees a token.
 */
@Injectable({ providedIn: 'root' })
export class AuthApi {
  private readonly http = inject(HttpClient);

  /** 200 → user; 401 INVALID_CREDENTIALS → ApiError (same for every failure reason). */
  login(email: string, password: string): Observable<SessionUser> {
    return this.http
      .post<AuthUserResponse>('/v1/auth/login', { email, password })
      .pipe(map((body) => body.data.user));
  }

  /** 204 always (idempotent). */
  logout(): Observable<void> {
    return this.http.post<void>('/v1/auth/logout', null).pipe(map(() => undefined));
  }

  /**
   * The session's user, or null when nobody is logged in (200 `{ user: null }`). A 401 is still read
   * as null: an API pod from before P13 Q4 answers that way during a rolling deploy. Other failures
   * propagate.
   */
  me(): Observable<SessionUser | null> {
    return this.http.get<MeResponse>('/v1/auth/me').pipe(
      map((body) => body.data.user),
      catchError((error: unknown) =>
        error instanceof ApiError && error.status === 401 ? of(null) : throwError(() => error),
      ),
    );
  }
}
