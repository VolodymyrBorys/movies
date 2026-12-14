import { describe, expect, it } from "vitest";
import {
  CURRENT_SCRYPT_PARAMS,
  hashPassword,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  needsRehash,
  parsePasswordHash,
  PasswordHashFormatError,
  PasswordPolicyError,
  validateNewPassword,
  verifyPassword,
} from "./password.ts";

// Real scrypt with the production params (32 MiB, tens of ms per call): the maxmem bound and
// the format are part of what is tested. Cheaper params only where the test is about params.

const PASSWORD = "correct horse battery staple";
const CHEAP = { ln: 10, r: 8, p: 1 };

describe("hashPassword / verifyPassword", () => {
  it("round-trips with the current params and rejects a wrong password", async () => {
    const stored = await hashPassword(PASSWORD);

    expect(stored).toMatch(/^\$scrypt\$ln=15,r=8,p=3\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(stored.startsWith("$scrypt$")).toBe(true); // DB CHECK app_users_password_hash_scrypt
    await expect(verifyPassword(PASSWORD, stored)).resolves.toBe(true);
    await expect(verifyPassword(`${PASSWORD}!`, stored)).resolves.toBe(false);
    await expect(verifyPassword("", stored)).resolves.toBe(false);
  });

  it("uses a fresh salt per hash", async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD, CHEAP), hashPassword(PASSWORD, CHEAP)]);
    expect(a).not.toBe(b);
    expect(parsePasswordHash(a).salt.equals(parsePasswordHash(b).salt)).toBe(false);
  });

  it("treats composed and decomposed Unicode as the same password (NFKC)", async () => {
    const composed = "пароль-йожик-2026"; // й as one code point
    const decomposed = composed.normalize("NFD"); // и + combining breve
    expect(decomposed).not.toBe(composed);

    const stored = await hashPassword(composed, CHEAP);
    await expect(verifyPassword(decomposed, stored)).resolves.toBe(true);
  });

  it("verifies with the params stored in the hash, not the current ones", async () => {
    const old = await hashPassword(PASSWORD, CHEAP);
    expect(old).toContain("$ln=10,r=8,p=1$");
    await expect(verifyPassword(PASSWORD, old)).resolves.toBe(true);
  });

  it("returns false for an absurdly long candidate without deriving a key", async () => {
    const stored = await hashPassword(PASSWORD, CHEAP);
    await expect(verifyPassword("x".repeat(MAX_PASSWORD_LENGTH * 4 + 1), stored)).resolves.toBe(false);
  });
});

describe("needsRehash", () => {
  it("is false for the current params and true for any other", async () => {
    expect(needsRehash(await hashPassword(PASSWORD))).toBe(false);
    expect(needsRehash(await hashPassword(PASSWORD, CHEAP))).toBe(true);
    expect(needsRehash(await hashPassword(PASSWORD, { ...CURRENT_SCRYPT_PARAMS, p: 1 }))).toBe(true);
  });
});

describe("parsePasswordHash", () => {
  const salt = Buffer.alloc(16, 1).toString("base64url");
  const key = Buffer.alloc(32, 2).toString("base64url");

  it.each([
    ["not scrypt", "$2b$10$abcdefghijklmnopqrstuv"],
    ["empty", ""],
    ["missing key", `$scrypt$ln=15,r=8,p=3$${salt}`],
    ["standard base64 chars", `$scrypt$ln=15,r=8,p=3$${salt}+/$${key}`],
    ["ln = 0", `$scrypt$ln=0,r=8,p=3$${salt}$${key}`],
    // A tampered row must not make one login allocate gigabytes.
    ["ln over the bound", `$scrypt$ln=21,r=8,p=3$${salt}$${key}`],
    ["r over the bound", `$scrypt$ln=15,r=33,p=3$${salt}$${key}`],
    ["p over the bound", `$scrypt$ln=15,r=8,p=17$${salt}$${key}`],
    ["short salt", `$scrypt$ln=15,r=8,p=3$${Buffer.alloc(8).toString("base64url")}$${key}`],
    ["short key", `$scrypt$ln=15,r=8,p=3$${salt}$${Buffer.alloc(16).toString("base64url")}`],
  ])("rejects %s", (_name, stored) => {
    expect(() => parsePasswordHash(stored)).toThrow(PasswordHashFormatError);
  });

  it("verifyPassword surfaces a broken hash as PasswordHashFormatError, not as false", async () => {
    await expect(verifyPassword(PASSWORD, "$scrypt$garbage")).rejects.toBeInstanceOf(PasswordHashFormatError);
  });
});

describe("validateNewPassword", () => {
  it("accepts the exact bounds (counted in code points)", () => {
    expect(() => validateNewPassword("a".repeat(MIN_PASSWORD_LENGTH))).not.toThrow();
    expect(() => validateNewPassword("a".repeat(MAX_PASSWORD_LENGTH))).not.toThrow();
    // One emoji = 2 UTF-16 units but 1 character: counting units would reject the max and
    // accept half the min.
    expect(() => validateNewPassword("🔑".repeat(MAX_PASSWORD_LENGTH))).not.toThrow();
    expect(() => validateNewPassword("🔑".repeat(MIN_PASSWORD_LENGTH - 1))).toThrow(PasswordPolicyError);
  });

  it.each([
    ["too short", "a".repeat(MIN_PASSWORD_LENGTH - 1), /at least/],
    ["too long", "a".repeat(MAX_PASSWORD_LENGTH + 1), /at most/],
  ])("rejects %s", (_name, password, message) => {
    expect(() => validateNewPassword(password)).toThrow(PasswordPolicyError);
    expect(() => validateNewPassword(password)).toThrow(message);
  });
});
