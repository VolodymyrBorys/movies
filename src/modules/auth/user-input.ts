// Pure input rules for app users (P12.2). No database import: unit tests and the CLI's
// argument checks run without PG configuration.

// Must match the CHECKs of migrations/1797064918370_app_users_app_sessions.sql.
export const USER_ROLES = ["admin", "viewer"] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const MAX_EMAIL_LENGTH = 254;

export class UserValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserValidationError";
  }
}

/**
 * Same normalization the DB CHECK `app_users_email_normalized` requires (trim + lower-case):
 * login and CLI both go through it, so `Bob@X.io` and `bob@x.io` are one account.
 * LAB: simplified — no IDN / Unicode normalization of the address.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Returns the normalized email; same rules as the DB CHECKs, as readable errors. */
export function validateEmail(email: string): string {
  const normalized = normalizeEmail(email);
  if (normalized.length < 3 || normalized.length > MAX_EMAIL_LENGTH) {
    throw new UserValidationError(`email must be 3–${MAX_EMAIL_LENGTH} characters`);
  }
  if (normalized.indexOf("@") < 1) {
    throw new UserValidationError("email must contain '@' after at least one character");
  }
  return normalized;
}

export function parseRole(role: string): UserRole {
  if ((USER_ROLES as readonly string[]).includes(role)) return role as UserRole;
  throw new UserValidationError(`role must be one of: ${USER_ROLES.join(", ")}`);
}
