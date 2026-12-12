/**
 * Only same-app paths are allowed as a post-login target. `returnUrl` comes from the query string,
 * so without this check `/login?returnUrl=https://evil.example` (or `//evil.example`, `/\evil.example`,
 * which browsers treat as protocol-relative) would be an open redirect.
 */
export function safeReturnUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  if (raw === '/login' || raw.startsWith('/login?') || raw.startsWith('/login#')) return '/';
  return raw;
}
