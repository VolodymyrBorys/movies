import { safeReturnUrl } from './return-url';

describe('safeReturnUrl', () => {
  it.each([
    ['/account', '/account'],
    ['/movies/1?tab=review#top', '/movies/1?tab=review#top'],
  ])('keeps the in-app path %s', (raw, expected) => {
    expect(safeReturnUrl(raw)).toBe(expected);
  });

  it.each([
    ['https://evil.example', 'absolute URL'],
    ['//evil.example/x', 'protocol-relative'],
    ['/\\evil.example', 'backslash protocol-relative'],
    ['javascript:alert(1)', 'scheme'],
    ['account', 'relative path'],
    ['/login', 'login loop'],
    ['/login?returnUrl=/x', 'login loop with query'],
    ['', 'empty'],
  ])('rejects %s (%s)', (raw) => {
    expect(safeReturnUrl(raw)).toBe('/');
  });

  it('rejects non-strings', () => {
    expect(safeReturnUrl(null)).toBe('/');
    expect(safeReturnUrl(['/a'])).toBe('/');
  });
});
