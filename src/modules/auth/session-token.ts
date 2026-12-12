import { createHash, randomBytes } from "node:crypto";

// Session token + cookie (P12.3). Threat model T5/T6/T7/T8/T14 in docs/progress/auth.md.
//
// The token is 256 random bits, sent only in the cookie. The DB stores sha256(token): a DB
// dump yields no usable session (T5). No HMAC/pepper needed — the token is random, not a
// guessable value, so a plain hash cannot be brute-forced.

export const SESSION_COOKIE = "__Host-sid";

const TOKEN_BYTES = 32;
/** base64url of 32 bytes, no padding. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface NewSessionToken {
  /** Goes into the cookie only; never logged, never stored. */
  token: string;
  /** Primary key of app_sessions (32 bytes, DB CHECK app_sessions_token_hash_sha256). */
  tokenHash: Buffer;
}

export function newSessionToken(): NewSessionToken {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  return { token, tokenHash: hashSessionToken(token) };
}

export function hashSessionToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function isWellFormedToken(token: string): boolean {
  return TOKEN_PATTERN.test(token);
}

/**
 * Value of our cookie from a `Cookie` header, or null. Parsed by hand (no cookie-parser):
 * `name=value` pairs separated by `;`. A header with the name twice is ambiguous — a
 * subdomain could have planted the second one — so it counts as no session at all. The
 * `__Host-` prefix already stops browsers from accepting such a cookie from a subdomain (T14).
 */
export function readSessionCookie(header: string | undefined): string | null {
  if (header === undefined) return null;

  let found: string | null = null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    if (found !== null) return null;
    found = part.slice(eq + 1).trim();
  }
  return found !== null && isWellFormedToken(found) ? found : null;
}

/**
 * `__Host-` requires Secure, Path=/ and no Domain (T14). HttpOnly: not readable from JS (T6).
 * SameSite=Strict: not sent on cross-site requests, incl. top-level navigations (T9).
 * Max-Age = absolute TTL; the server enforces both TTLs regardless of what the browser keeps.
 * LAB: on http://localhost browsers accept Secure cookies; curl/k6 ignore the attribute.
 */
export function sessionCookieHeader(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAgeSeconds}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict`;
}
