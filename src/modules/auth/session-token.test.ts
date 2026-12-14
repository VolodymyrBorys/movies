import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  clearSessionCookieHeader,
  hashSessionToken,
  isWellFormedToken,
  newSessionToken,
  readSessionCookie,
  SESSION_COOKIE,
  sessionCookieHeader,
} from "./session-token.ts";

describe("newSessionToken", () => {
  it("is 256 random bits as base64url, stored only as its sha256 (32 bytes)", () => {
    const a = newSessionToken();
    const b = newSessionToken();

    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a.token, "base64url")).toHaveLength(32);
    expect(a.token).not.toBe(b.token);
    expect(a.tokenHash).toHaveLength(32); // DB CHECK app_sessions_token_hash_sha256
    expect(a.tokenHash.equals(createHash("sha256").update(a.token).digest())).toBe(true);
    expect(a.tokenHash.equals(hashSessionToken(a.token))).toBe(true);
    expect(a.tokenHash.toString("base64url")).not.toBe(a.token);
  });
});

describe("readSessionCookie", () => {
  const token = newSessionToken().token;

  it("finds our cookie among others, with or without spaces", () => {
    expect(readSessionCookie(`${SESSION_COOKIE}=${token}`)).toBe(token);
    expect(readSessionCookie(`theme=dark; ${SESSION_COOKIE}=${token}; lang=uk`)).toBe(token);
    expect(readSessionCookie(`theme=dark;${SESSION_COOKIE}=${token}`)).toBe(token);
  });

  it.each([
    ["no header", undefined],
    ["empty header", ""],
    ["other cookies only", "theme=dark; sid=abc"],
    ["name without the __Host- prefix", `sid=${token}`],
    ["empty value", `${SESSION_COOKIE}=`],
    ["malformed value", `${SESSION_COOKIE}=not-a-token`],
    ["value too long", `${SESSION_COOKIE}=${token}A`],
    // Ambiguous: a second copy could have been planted; never pick one of them.
    ["the cookie twice", `${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${newSessionToken().token}`],
  ])("returns null for %s", (_name, header) => {
    expect(readSessionCookie(header)).toBeNull();
  });

  it("rejects a well-formed-looking token with foreign characters", () => {
    expect(isWellFormedToken(`${token.slice(0, 42)}+`)).toBe(false);
  });
});

describe("cookie headers", () => {
  it("sets a __Host- cookie: Secure, HttpOnly, SameSite=Strict, Path=/, no Domain", () => {
    const header = sessionCookieHeader("TOKEN", 43200);
    expect(header.startsWith(`${SESSION_COOKIE}=TOKEN;`)).toBe(true);
    const attributes = header.split("; ").slice(1);
    expect(attributes).toEqual(expect.arrayContaining(["Max-Age=43200", "Path=/", "Secure", "HttpOnly", "SameSite=Strict"]));
    expect(header).not.toMatch(/Domain=/i);
  });

  it("clears with the same attributes and Max-Age=0", () => {
    const header = clearSessionCookieHeader();
    expect(header.startsWith(`${SESSION_COOKIE}=;`)).toBe(true);
    expect(header).toContain("Max-Age=0");
    expect(header).toContain("Path=/");
    expect(header).toContain("Secure");
  });
});
