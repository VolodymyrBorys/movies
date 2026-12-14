import { pollDelay, type ReviewPollConfig } from './review-poll';

const config: ReviewPollConfig = {
  initialDelayMs: 1000,
  maxDelayMs: 8000,
  maxWaitMs: 120_000,
  maxConsecutiveErrors: 3,
};

describe('pollDelay', () => {
  it('grows ×1.5 per attempt and is capped', () => {
    const mid = () => 0.5; // jitter factor exactly 1.0
    expect([0, 1, 2, 3, 10].map((n) => pollDelay(n, config, mid))).toEqual([
      1000, 1500, 2250, 3375, 8000,
    ]);
  });

  it('applies ±20 % jitter', () => {
    expect(pollDelay(0, config, () => 0)).toBe(800);
    expect(pollDelay(0, config, () => 0.999999)).toBe(1200);
    expect(pollDelay(10, config, () => 0.999999)).toBe(9600);
  });
});
