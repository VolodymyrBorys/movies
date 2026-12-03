import type { PoolClient } from "pg";
import { PG } from "../../infrastructure/postgres.ts";
import { captureTraceContext } from "../../infrastructure/trace-context.ts";
import {
  DOCUMENT_INGEST_REQUESTED_ROUTING_KEY,
  type DocumentIngestRequestedMessage,
} from "./document-messages.ts";
import {
  contentSha256,
  type SaveDocumentInput,
  type SaveDocumentResult,
  validateDocumentInput,
} from "./document-input.ts";

// Producer side of queue ingestion (P7.4): store a document and enqueue its indexing in ONE
// transaction (outbox) — a document is never saved without its message, and a message never
// names a document that was rolled back. Shared by the CLI (scripts/ingest-documents.ts) and,
// once auth exists, an HTTP endpoint.

class DocumentsRepository {
  async saveDocument(input: SaveDocumentInput): Promise<SaveDocumentResult> {
    validateDocumentInput(input);
    return PG.transaction((client) => this.saveInTransaction(client, input));
  }

  private async saveInTransaction(
    client: PoolClient,
    { source, content, force = false }: SaveDocumentInput,
  ): Promise<SaveDocumentResult> {
    // One statement for insert / update / no-op. Concurrent saves of the same source
    // serialize on the row (ON CONFLICT takes its lock); each compares against the committed
    // content, so two different contents give two versions, two identical ones only one.
    // A new version clears the previous version's failure and attempts; the lease columns
    // stay: a worker still on the old version finds the version changed when it finishes
    // (step 4) and the queued message of the new version does the work.
    const saved = await client.query<{ id: string; version: number; inserted: boolean }>(
      `
        INSERT INTO documents (source, content, content_sha256)
        VALUES ($1, $2, $3)
        ON CONFLICT (source) DO UPDATE
          SET content        = EXCLUDED.content,
              content_sha256 = EXCLUDED.content_sha256,
              version        = documents.version + 1,
              failed_version = NULL,
              attempts       = 0,
              last_error     = NULL,
              updated_at     = now()
          WHERE $4::boolean
             OR documents.content_sha256 IS DISTINCT FROM EXCLUDED.content_sha256
        RETURNING id, version, (xmax = 0) AS inserted
      `,
      [source, content, contentSha256(content), force],
    );
    const row = saved.rows[0];

    if (!row) {
      // The WHERE of DO UPDATE was false: the row exists with the same content. Same
      // transaction, new statement → sees the row that blocked the insert.
      const existing = await client.query<{ id: string; version: number }>(
        "SELECT id, version FROM documents WHERE source = $1",
        [source],
      );
      const current = existing.rows[0];
      if (!current) {
        throw new Error("document conflict without a row (deleted concurrently)");
      }
      return { kind: "unchanged", documentId: current.id, version: current.version };
    }

    await this.enqueueIngestRequested(client, row.id, row.version);
    return { kind: row.inserted ? "created" : "updated", documentId: row.id, version: row.version };
  }

  private async enqueueIngestRequested(
    client: PoolClient,
    documentId: string,
    version: number,
  ): Promise<void> {
    const message: DocumentIngestRequestedMessage = { schemaVersion: 1, documentId, version };
    // NULL outside a span (e.g. the CLI without tracing), as for reviews (P6.2).
    const traceContext = captureTraceContext();

    await client.query(
      `
        INSERT INTO message_outbox
          (aggregate_type, aggregate_id, routing_key, payload, trace_context)
        VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
      `,
      [
        "document",
        documentId,
        DOCUMENT_INGEST_REQUESTED_ROUTING_KEY,
        JSON.stringify(message),
        traceContext === null ? null : JSON.stringify(traceContext),
      ],
    );
  }
}

export const documentsRepository = new DocumentsRepository();
