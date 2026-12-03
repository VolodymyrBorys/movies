import { createHash } from "node:crypto";

// Pure parts of the document producer (P7.4): input rules and the content hash. No database
// import, so unit tests and `ingest-documents.ts --dry-run` run without PG configuration.

// Must match the CHECKs of migrations/1796295357874_documents.sql.
export const MAX_DOCUMENT_BYTES = 1_048_576;
export const MAX_SOURCE_LENGTH = 512;

export class DocumentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentValidationError";
  }
}

export interface SaveDocumentInput {
  /** Natural key (e.g. repo-relative path): the same source updates the same row. */
  source: string;
  content: string;
  /**
   * New version even when the content is unchanged — re-index after a chunking or
   * embedding-profile change, or retry a failed version.
   */
  force?: boolean;
}

export type SaveDocumentResult =
  | { kind: "created" | "updated"; documentId: string; version: number }
  /** Same content (by SHA-256) and no force: no new version, no message. */
  | { kind: "unchanged"; documentId: string; version: number };

export function contentSha256(content: string): Buffer {
  return createHash("sha256").update(content, "utf8").digest();
}

/** Same rules as the DB CHECKs, as readable errors before the round-trip. */
export function validateDocumentInput(input: SaveDocumentInput): void {
  const { source, content } = input;

  if (source.trim().length === 0) {
    throw new DocumentValidationError("source cannot be empty");
  }
  if (source.length > MAX_SOURCE_LENGTH) {
    throw new DocumentValidationError(`source is longer than ${MAX_SOURCE_LENGTH} characters`);
  }
  if (content.trim().length === 0) {
    throw new DocumentValidationError("content cannot be empty");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_DOCUMENT_BYTES) {
    throw new DocumentValidationError(`content is larger than ${MAX_DOCUMENT_BYTES} bytes`);
  }
  // PostgreSQL text cannot hold NUL; the driver error would not name the document.
  if (content.includes("\u0000")) {
    throw new DocumentValidationError("content contains a NUL character (binary file?)");
  }
}
