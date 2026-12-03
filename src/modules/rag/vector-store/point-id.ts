import { createHash } from "node:crypto";

// Deterministic Qdrant point IDs (P7.4): the same chunk of the same document always gets the
// same ID, so a redelivered ingestion message overwrites its own points instead of adding
// duplicates (upsert = idempotent write). Qdrant accepts only unsigned integers or UUIDs as
// IDs, hence a name-based UUID.
//
// UUID version 5 (RFC 9562 §5.5, formerly RFC 4122 §4.3): SHA-1 over namespace bytes + name
// bytes, first 16 bytes, version and variant bits overwritten. Implemented here (no `uuid`
// dependency): ~10 lines, and the mechanism stays visible.

/**
 * Namespace of this service's point IDs. Generated once (random v4) and fixed: changing it
 * changes every point ID — a full re-index with the old points left behind.
 */
export const POINT_ID_NAMESPACE = "a074031e-f372-4bd9-bb31-223eea5769d2";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuidV5(name: string, namespace: string): string {
  if (!UUID_PATTERN.test(namespace)) {
    throw new Error("uuidV5: namespace must be a UUID");
  }

  const hash = createHash("sha1")
    .update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
    .update(name, "utf8")
    .digest();

  const bytes = hash.subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10xx (RFC)

  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Point ID of one chunk. Not versioned: version N+1 overwrites chunk i of version N in
 * place; chunks N+1 no longer has are removed by the stale-points delete
 * (QdrantDocumentService.replaceDocumentChunks).
 */
export function pointIdFor(documentId: string, chunkIndex: number): string {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw new Error("pointIdFor: chunkIndex must be a non-negative integer");
  }
  // `:` cannot be ambiguous: chunkIndex is digits only, so the last `:` splits the name.
  return uuidV5(`${documentId}:${chunkIndex}`, POINT_ID_NAMESPACE);
}
