import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import type { EnvironmentProviders, Provider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { apiErrorInterceptor } from '../api/api-error.interceptor';
import type { SessionUser } from '../api/api.types';

export const viewer: SessionUser = { id: 'u1', email: 'viewer@example.test', role: 'viewer' };
export const admin: SessionUser = { id: 'u2', email: 'admin@example.test', role: 'admin' };

/** The app's real HTTP stack (interceptor included) against HttpTestingController. */
export function httpTestingProviders(): (Provider | EnvironmentProviders)[] {
  return [provideHttpClient(withInterceptors([apiErrorInterceptor])), provideHttpClientTesting()];
}

/** Answers the pending GET /v1/auth/me like the API: 200 with a user, or 200 `{ user: null }`. */
export function flushMe(user: SessionUser | null): void {
  TestBed.inject(HttpTestingController).expectOne('/v1/auth/me').flush({ data: { user } });
}
