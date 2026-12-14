import { describe, expect, it } from "vitest";
import { MAX_EMAIL_LENGTH, normalizeEmail, parseRole, UserValidationError, validateEmail } from "./user-input.ts";

describe("normalizeEmail / validateEmail", () => {
  it("trims and lower-cases (DB CHECK app_users_email_normalized)", () => {
    expect(normalizeEmail("  Bob@Example.IO \n")).toBe("bob@example.io");
    expect(validateEmail(" Bob@Example.IO")).toBe("bob@example.io");
  });

  it("accepts the length bounds", () => {
    expect(validateEmail("a@b")).toBe("a@b");
    const long = `${"a".repeat(MAX_EMAIL_LENGTH - 2)}@b`;
    expect(validateEmail(long)).toBe(long);
  });

  it.each([
    ["too short", "a@"],
    ["too long", `${"a".repeat(MAX_EMAIL_LENGTH - 1)}@b`],
    ["no @", "bob.example.io"],
    ["@ first", "@example.io"],
    ["only spaces", "   "],
  ])("rejects %s", (_name, email) => {
    expect(() => validateEmail(email)).toThrow(UserValidationError);
  });
});

describe("parseRole", () => {
  it("accepts the roles of the DB CHECK and nothing else", () => {
    expect(parseRole("admin")).toBe("admin");
    expect(parseRole("viewer")).toBe("viewer");
    expect(() => parseRole("Admin")).toThrow(UserValidationError);
    expect(() => parseRole("root")).toThrow(UserValidationError);
  });
});
