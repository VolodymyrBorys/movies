import { ApiError } from '../../core/api/api-error';
import { isUncertainSaveError, newIdempotencyKey, saveRetryDelay } from './save-retry';

const config = { retries: 2, baseDelayMs: 500, maxDelayMs: 4000 };
const err = (status: number, retryAfter: number | null = null) =>
  new ApiError(status, 'X', 'x', retryAfter);

describe('save retry policy (P10.7 f)', () => {
  it.each([
    [0, true],
    [500, true],
    [503, true],
    [504, true],
    [400, false],
    [403, false],
    [404, false],
    [412, false],
    [422, false],
  ])('status %i uncertain: %s', (status, expected) => {
    expect(isUncertainSaveError(err(status))).toBe(expected);
  });

  it('is never uncertain for a non-API error', () => {
    expect(isUncertainSaveError(new Error('boom'))).toBe(false);
  });

  it('backs off exponentially with ±20 % jitter, capped', () => {
    expect(saveRetryDelay(1, err(503), config, () => 0.5)).toBe(500);
    expect(saveRetryDelay(2, err(503), config, () => 0.5)).toBe(1000);
    expect(saveRetryDelay(2, err(503), config, () => 0)).toBe(800);
    expect(saveRetryDelay(2, err(503), config, () => 1)).toBe(1200);
    expect(saveRetryDelay(10, err(503), config, () => 0.5)).toBe(4000);
  });

  it('follows Retry-After, within the cap', () => {
    expect(saveRetryDelay(1, err(503, 2), config)).toBe(2000);
    expect(saveRetryDelay(1, err(503, 60), config)).toBe(4000);
  });

  it('creates keys the server accepts (printable ASCII, ≤ 255) and unique', () => {
    const a = newIdempotencyKey();
    expect(a).toMatch(/^[!-~]{1,255}$/);
    expect(newIdempotencyKey()).not.toBe(a);
  });
});
