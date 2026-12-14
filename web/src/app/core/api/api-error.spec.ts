import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { ApiError, CLIENT_ERROR_CODES, parseRetryAfter, toApiError } from './api-error';

describe('parseRetryAfter', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');

  it('reads delay-seconds', () => {
    expect(parseRetryAfter('7', now)).toBe(7);
    expect(parseRetryAfter(' 0 ', now)).toBe(0);
  });

  it('reads an HTTP-date relative to now, never negative', () => {
    expect(parseRetryAfter('Sat, 12 Dec 2026 10:00:30 GMT', now)).toBe(30);
    expect(parseRetryAfter('Sat, 12 Dec 2026 09:59:00 GMT', now)).toBe(0);
  });

  it('returns null for absent or malformed values', () => {
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter('-5', now)).toBeNull();
    expect(parseRetryAfter('1.5', now)).toBeNull();
  });
});

describe('toApiError', () => {
  it('maps the API error body, status and Retry-After', () => {
    const error = toApiError(
      new HttpErrorResponse({
        status: 429,
        error: { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
        headers: new HttpHeaders({ 'Retry-After': '3' }),
      }),
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      message: 'Too many requests',
      retryAfterSeconds: 3,
    });
  });

  it('maps status 0 to NETWORK_ERROR', () => {
    const error = toApiError(
      new HttpErrorResponse({ status: 0, error: new ProgressEvent('error') }),
    );
    expect(error).toMatchObject({ status: 0, code: CLIENT_ERROR_CODES.network });
  });

  it('maps a non-API body (proxy HTML) to UNEXPECTED_RESPONSE with the status kept', () => {
    const error = toApiError(
      new HttpErrorResponse({ status: 502, error: '<html>Bad Gateway</html>' }),
    );
    expect(error).toMatchObject({ status: 502, code: CLIENT_ERROR_CODES.unexpected });
  });

  it('rejects a body whose error fields have the wrong types', () => {
    const error = toApiError(new HttpErrorResponse({ status: 400, error: { error: { code: 1 } } }));
    expect(error.code).toBe(CLIENT_ERROR_CODES.unexpected);
  });

  it('wraps non-HTTP errors and passes ApiError through', () => {
    const original = new ApiError(412, 'PRECONDITION_FAILED', 'changed');
    expect(toApiError(original)).toBe(original);
    expect(toApiError(new TypeError('boom'))).toMatchObject({
      status: 0,
      code: CLIENT_ERROR_CODES.unexpected,
      message: 'boom',
    });
  });
});
