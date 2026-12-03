import { z } from "zod";

// Broker message contract between the document producer (via message_outbox, P7.4) and the
// ingestion consumer. Claim check: the message names the document and the version to index;
// the text stays in PostgreSQL (`documents`). Changing a field is a contract change: bump
// schemaVersion and keep the consumer able to read the previous version while old messages
// may still be queued.

export const DOCUMENT_INGEST_REQUESTED_ROUTING_KEY = "document.ingest.requested";

export interface DocumentIngestRequestedMessage {
  schemaVersion: 1;
  documentId: string;
  /** documents.version at enqueue time; an older version than the row's is superseded. */
  version: number;
}

// Consumer-side validation: the queue is a trust boundary (anyone with publish rights on the
// exchange can put a message there). Extra fields are tolerated for forward compatibility.
const documentIngestRequestedSchema = z.object({
  schemaVersion: z.literal(1),
  documentId: z.uuid(),
  version: z.number().int().min(1),
});

export type ParseDocumentIngestRequestedResult =
  | { ok: true; message: DocumentIngestRequestedMessage }
  | { ok: false; error: string };

export function parseDocumentIngestRequestedMessage(
  content: Buffer,
): ParseDocumentIngestRequestedResult {
  let json: unknown;
  try {
    json = JSON.parse(content.toString("utf8"));
  } catch {
    return { ok: false, error: "body is not valid JSON" };
  }

  const result = documentIngestRequestedSchema.safeParse(json);
  if (!result.success) {
    // Paths and messages only, never the values (body is untrusted).
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `invalid ${DOCUMENT_INGEST_REQUESTED_ROUTING_KEY} message: ${details}` };
  }

  return { ok: true, message: result.data };
}
