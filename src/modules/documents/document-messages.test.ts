import { describe, expect, it } from "vitest";
import { parseDocumentIngestRequestedMessage } from "./document-messages.ts";

const DOCUMENT_ID = "0b8a4c1e-9d2f-4a3b-8c5d-6e7f8091a2b3";

const parse = (value: unknown) =>
  parseDocumentIngestRequestedMessage(Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));

describe("parseDocumentIngestRequestedMessage", () => {
  it("accepts a v1 message and tolerates extra fields", () => {
    expect(parse({ schemaVersion: 1, documentId: DOCUMENT_ID, version: 3, extra: true })).toEqual({
      ok: true,
      message: { schemaVersion: 1, documentId: DOCUMENT_ID, version: 3 },
    });
  });

  it.each([
    ["not JSON", "{", /not valid JSON/],
    ["unknown schemaVersion", { schemaVersion: 2, documentId: DOCUMENT_ID, version: 1 }, /schemaVersion/],
    ["non-uuid documentId", { schemaVersion: 1, documentId: "docs/a.md", version: 1 }, /documentId/],
    ["version 0", { schemaVersion: 1, documentId: DOCUMENT_ID, version: 0 }, /version/],
    ["fractional version", { schemaVersion: 1, documentId: DOCUMENT_ID, version: 1.5 }, /version/],
    ["missing version", { schemaVersion: 1, documentId: DOCUMENT_ID }, /version/],
  ])("rejects %s", (_name, value, error) => {
    const result = parse(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(error);
  });

  it("never echoes the offending value", () => {
    const result = parse({ schemaVersion: 1, documentId: "secret-looking-value", version: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain("secret-looking-value");
  });
});
