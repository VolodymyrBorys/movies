import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  contentSha256,
  DocumentValidationError,
  MAX_DOCUMENT_BYTES,
  MAX_SOURCE_LENGTH,
  validateDocumentInput,
} from "./document-input.ts";

// Pure parts of the producer (document-input.ts). The transaction (insert/update/unchanged + outbox) is covered
// by documents.repository.int.test.ts against real PostgreSQL.

describe("contentSha256", () => {
  it("is SHA-256 of the UTF-8 bytes (32 bytes, as the DB CHECK requires)", () => {
    const hash = contentSha256("Привіт");
    expect(hash).toHaveLength(32);
    expect(hash.equals(createHash("sha256").update(Buffer.from("Привіт", "utf8")).digest())).toBe(true);
  });
});

describe("validateDocumentInput", () => {
  const ok = { source: "docs/a.md", content: "# A\n\ntext" };

  it("accepts a normal document and the exact limits", () => {
    expect(() => validateDocumentInput(ok)).not.toThrow();
    expect(() =>
      validateDocumentInput({ source: "s".repeat(MAX_SOURCE_LENGTH), content: "x".repeat(MAX_DOCUMENT_BYTES) }),
    ).not.toThrow();
  });

  it.each([
    ["empty source", { ...ok, source: "  " }, /source cannot be empty/],
    ["long source", { ...ok, source: "s".repeat(MAX_SOURCE_LENGTH + 1) }, /source is longer/],
    ["empty content", { ...ok, content: "\n \t" }, /content cannot be empty/],
    ["content over the limit", { ...ok, content: "x".repeat(MAX_DOCUMENT_BYTES + 1) }, /larger than/],
    // 2 bytes per character in UTF-8: under the limit in characters, over it in bytes.
    ["limit counted in bytes", { ...ok, content: "ї".repeat(MAX_DOCUMENT_BYTES / 2 + 1) }, /larger than/],
    ["NUL character", { ...ok, content: "a\u0000b" }, /NUL/],
  ])("rejects %s", (_name, input, message) => {
    expect(() => validateDocumentInput(input)).toThrow(DocumentValidationError);
    expect(() => validateDocumentInput(input)).toThrow(message);
  });
});
