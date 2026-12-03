// Broker message contract between the document producer (via message_outbox, P7.4) and the
// ingestion consumer. Claim check: the message names the document and the version to index;
// the text stays in PostgreSQL (`documents`). Changing a field is a contract change: bump
// schemaVersion and keep the consumer able to read the previous version while old messages
// may still be queued. Consumer-side parsing: step 4.

export const DOCUMENT_INGEST_REQUESTED_ROUTING_KEY = "document.ingest.requested";

export interface DocumentIngestRequestedMessage {
  schemaVersion: 1;
  documentId: string;
  /** documents.version at enqueue time; an older version than the row's is superseded. */
  version: number;
}
