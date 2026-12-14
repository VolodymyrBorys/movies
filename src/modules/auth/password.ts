import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

// Password hashing (P12.2): scrypt from node:crypto, no dependency. Threat model T3/T4 in
// docs/progress/auth.md.
//
// Parameters: OWASP Password Storage Cheat Sheet (checked 2026-12-12) lists N=2^17 r=8 p=1
// (128 MiB) and equivalent lower-memory settings; N=2^15 r=8 p=3 (32 MiB) is one of them.
// Chosen for memory: crypto.scrypt runs on the libuv threadpool (4 threads by default), so
// 4 concurrent logins with 128 MiB each = 512 MiB, twice the api pod limit (256 Mi).
// p=3 costs CPU (three sequential passes in OpenSSL), not memory.
//
// Stored format (PHC-like, params travel with the hash so they can be raised later and
// old hashes upgraded on the next login — `needsRehash`):
//   $scrypt$ln=15,r=8,p=3$<salt>$<hash>     (base64url without padding)

export interface ScryptParams {
  /** log2(N), the CPU/memory cost. */
  ln: number;
  /** Block size. */
  r: number;
  /** Parallelization. */
  p: number;
}

export const CURRENT_SCRYPT_PARAMS: Readonly<ScryptParams> = { ln: 15, r: 8, p: 3 };

const SALT_BYTES = 16;
const KEY_BYTES = 32;

// Upper bounds for params read from the DB: a tampered or corrupted row must not make one
// login allocate gigabytes or spin for minutes (DoS). The current params sit well inside.
const MAX_LN = 20;
const MAX_R = 32;
const MAX_P = 16;

// NIST SP 800-63B: verifiers should accept at least 64 characters; the minimum length is a
// policy value (LAB: from memory, re-check the current revision). The maximum bounds work
// per request (the body limit is 1 MB); scrypt itself does not get slower with length beyond
// one HMAC pass, unlike some PBKDF2 implementations.
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

export class PasswordPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasswordPolicyError";
  }
}

/** A stored hash that cannot be parsed or has out-of-range params: data problem, not a wrong password. */
export class PasswordHashFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasswordHashFormatError";
  }
}

/**
 * Memory OpenSSL needs: 128·r·(N + p + 2) bytes. Node's default `maxmem` is 32 MiB, and
 * N=2^15, r=8 already needs 32 MiB plus the p blocks — without an explicit maxmem the call
 * fails with ERR_CRYPTO_INVALID_SCRYPT_PARAMS. Double the requirement as headroom.
 */
function maxmemFor({ ln, r, p }: ScryptParams): number {
  return 2 * 128 * r * (2 ** ln + p + 2);
}

function deriveKey(password: string, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  const options: ScryptOptions = {
    N: 2 ** params.ln,
    r: params.r,
    p: params.p,
    maxmem: maxmemFor(params),
  };
  return new Promise((resolve, reject) => {
    scrypt(normalizePassword(password), salt, KEY_BYTES, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/**
 * NFKC: the same password typed on different keyboards/OSes (composed vs decomposed
 * characters) must hash the same. Applied on hash and verify alike.
 */
function normalizePassword(password: string): string {
  return password.normalize("NFKC");
}

/** Policy for a NEW password (create / set-password). Never applied at login: an old password must still verify. */
export function validateNewPassword(password: string): void {
  const length = [...normalizePassword(password)].length; // code points, not UTF-16 units
  if (length < MIN_PASSWORD_LENGTH) {
    throw new PasswordPolicyError(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (length > MAX_PASSWORD_LENGTH) {
    throw new PasswordPolicyError(`password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
}

function encode(params: ScryptParams, salt: Buffer, key: Buffer): string {
  return `$scrypt$ln=${params.ln},r=${params.r},p=${params.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

interface ParsedHash {
  params: ScryptParams;
  salt: Buffer;
  key: Buffer;
}

const HASH_PATTERN = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

export function parsePasswordHash(stored: string): ParsedHash {
  const [, ln, r, p, salt, key] = HASH_PATTERN.exec(stored) ?? [];
  if (ln === undefined || r === undefined || p === undefined || salt === undefined || key === undefined) {
    throw new PasswordHashFormatError("unrecognized password hash format");
  }

  const params = { ln: Number(ln), r: Number(r), p: Number(p) };
  if (params.ln < 1 || params.ln > MAX_LN || params.r < 1 || params.r > MAX_R || params.p < 1 || params.p > MAX_P) {
    throw new PasswordHashFormatError("password hash params out of range");
  }

  const saltBytes = Buffer.from(salt, "base64url");
  const keyBytes = Buffer.from(key, "base64url");
  if (saltBytes.length < SALT_BYTES || keyBytes.length !== KEY_BYTES) {
    throw new PasswordHashFormatError("password hash salt or key has the wrong length");
  }
  return { params, salt: saltBytes, key: keyBytes };
}

export async function hashPassword(
  password: string,
  params: ScryptParams = CURRENT_SCRYPT_PARAMS,
): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(password, salt, params);
  return encode(params, salt, key);
}

/**
 * Constant-time comparison of the derived key. Throws PasswordHashFormatError for a broken
 * stored hash (callers log it and answer like a wrong password — never reveal which).
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const { params, salt, key } = parsePasswordHash(stored);
  // Length bound before the expensive call; such a password could never have been set.
  if (password.length > MAX_PASSWORD_LENGTH * 4) return false;
  const candidate = await deriveKey(password, salt, params);
  return timingSafeEqual(candidate, key);
}

/** True when the stored hash was made with other params than the current ones (upgrade on login). */
export function needsRehash(stored: string): boolean {
  const { params } = parsePasswordHash(stored);
  return (
    params.ln !== CURRENT_SCRYPT_PARAMS.ln ||
    params.r !== CURRENT_SCRYPT_PARAMS.r ||
    params.p !== CURRENT_SCRYPT_PARAMS.p
  );
}
