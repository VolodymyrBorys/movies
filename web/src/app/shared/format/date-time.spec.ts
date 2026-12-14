import { formatApiDate, parseApiDate } from './date-time';

describe('parseApiDate', () => {
  it('parses microsecond timestamps to the millisecond', () => {
    expect(parseApiDate('2026-11-19T10:00:00.123456Z')?.toISOString()).toBe(
      '2026-11-19T10:00:00.123Z',
    );
  });

  it('parses timestamps without fraction', () => {
    expect(parseApiDate('2026-11-19T10:00:00Z')?.toISOString()).toBe('2026-11-19T10:00:00.000Z');
  });

  it('returns null for garbage and formatApiDate falls back to the raw value', () => {
    expect(parseApiDate('not a date')).toBeNull();
    expect(formatApiDate('not a date')).toBe('not a date');
  });
});
