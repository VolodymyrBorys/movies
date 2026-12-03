import { randomUUID } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import { PG } from "../../infrastructure/postgres.ts";

// Worker side of `documents` (P7.4): state transitions driven by the ingestion consumer.
// The producer side (save + enqueue) is documents.repository.ts.
//
// The row decides, not the message: every delivery re-reads the document under a row lock,
// so duplicates and redeliveries resolve to "already indexed" / "someone else has it" /
// "a newer version exists". State is desired (`version`) vs achieved (`indexed_version`).
// Transitions out of a claim are guarded by `locked_by = $leaseToken` (per-claim token, as in
// review_jobs): the holder of an expired lease that was taken over can't overwrite the new
// owner's outcome.

export type DocumentClaimResult =
  | { kind: "missing" }
  /** The message names a version the row never had (not written by our producer). */
  | { kind: "invalid_version"; messageVersion: number; currentVersion: number }
  | { kind: "superseded"; messageVersion: number; currentVersion: number }
  | { kind: "duplicate"; reason: "indexed" | "failed" }
  | { kind: "lease_busy"; attempts: number }
  | { kind: "exhausted"; attempts: number }
  | {
      kind: "claimed";
      attempts: number;
      source: string;
      content: string;
      /** Pass to complete/release/fail: proves this claim still holds the lease. */
      leaseToken: string;
    };

export interface DocumentClaimOptions {
  workerId: string;
  leaseSeconds: number;
  maxAttempts: number;
}

export interface DocumentIndexedResult {
  version: number;
  chunkCount: number;
  collection: string;
}

interface DocumentForClaimRow extends QueryResultRow {
  source: string;
  content: string;
  version: number;
  indexed_version: number;
  failed_version: number | null;
  attempts: number;
  lease_active: boolean;
}

const MAX_ERROR_LENGTH = 4_000;

function truncateError(error: string): string {
  return error.slice(0, MAX_ERROR_LENGTH);
}

class DocumentIngestionRepository {
  /**
   * Decides what to do with a delivery of (`documentId`, `version`) and, when it is
   * processable, takes a lease and counts one more attempt — all under a row lock.
   */
  async claim(
    documentId: string,
    version: number,
    options: DocumentClaimOptions,
  ): Promise<DocumentClaimResult> {
    return PG.transaction((client) => this.claimInTransaction(client, documentId, version, options));
  }

  private async claimInTransaction(
    client: PoolClient,
    documentId: string,
    version: number,
    options: DocumentClaimOptions,
  ): Promise<DocumentClaimResult> {
    // FOR UPDATE: serializes concurrent deliveries of the same document and the producer's
    // ON CONFLICT update. The content read here is the one of `version` (checked below), so
    // the chunks match the version written to Qdrant.
    const { rows } = await client.query<DocumentForClaimRow>(
      `
        SELECT source,
               content,
               version,
               indexed_version,
               failed_version,
               attempts,
               (locked_until IS NOT NULL AND locked_until > now()) AS lease_active
        FROM documents
        WHERE id = $1
        FOR UPDATE
      `,
      [documentId],
    );
    const document = rows[0];

    // LAB: no delete path exists yet; a deleted row would leave its Qdrant points behind.
    if (document === undefined) return { kind: "missing" };

    if (version > document.version) {
      return { kind: "invalid_version", messageVersion: version, currentVersion: document.version };
    }
    // The newer version's own message does the work; its upsert + stale delete replaces
    // whatever this version would have written.
    if (version < document.version) {
      return { kind: "superseded", messageVersion: version, currentVersion: document.version };
    }

    if (document.indexed_version >= version) return { kind: "duplicate", reason: "indexed" };
    if (document.failed_version === version) return { kind: "duplicate", reason: "failed" };

    // Live lease: another consumer is on it (or crashed recently). An expired lease falls
    // through and is taken over — there is no separate sweeper.
    if (document.lease_active) return { kind: "lease_busy", attempts: document.attempts };

    // Attempts are counted at claim time, so a worker that dies mid-indexing still burns one.
    if (document.attempts >= options.maxAttempts) {
      await client.query(
        `
          UPDATE documents
          SET failed_version = $2,
              locked_by = NULL,
              locked_until = NULL,
              last_error = $3
          WHERE id = $1
        `,
        [documentId, version, `attempts exhausted (${document.attempts}/${options.maxAttempts})`],
      );
      return { kind: "exhausted", attempts: document.attempts };
    }

    const leaseToken = `${options.workerId}:${randomUUID()}`;
    const claimed = await client.query<{ attempts: number }>(
      `
        UPDATE documents
        SET attempts = attempts + 1,
            locked_by = $2,
            locked_until = now() + ($3 * interval '1 second')
        WHERE id = $1
        RETURNING attempts
      `,
      [documentId, leaseToken, options.leaseSeconds],
    );
    const attempts = claimed.rows[0]?.attempts;
    if (attempts === undefined) throw new Error("document claim UPDATE returned no row");

    return {
      kind: "claimed",
      attempts,
      leaseToken,
      source: document.source,
      content: document.content,
    };
  }

  /**
   * Records `result.version` as indexed. Still correct if the producer saved a newer version
   * meanwhile: indexed_version < version keeps that one pending for its own message.
   * `false`: the lease was lost; nothing written.
   */
  async complete(
    documentId: string,
    leaseToken: string,
    result: DocumentIndexedResult,
  ): Promise<boolean> {
    // GREATEST: never moves indexed_version back. failed_version of a version this one
    // covers is cleared (documents_failed_version_range requires failed > indexed).
    const { rowCount } = await PG.writeQuery(
      `
        UPDATE documents
        SET indexed_version = GREATEST(indexed_version, $3),
            indexed_chunks = $4,
            indexed_collection = $5,
            indexed_at = now(),
            failed_version = CASE WHEN failed_version <= $3 THEN NULL ELSE failed_version END,
            locked_by = NULL,
            locked_until = NULL,
            last_error = NULL
        WHERE id = $1
          AND locked_by = $2
      `,
      [documentId, leaseToken, result.version, result.chunkCount, result.collection],
    );
    return rowCount === 1;
  }

  /** Lease released for a later delivery (retry queue). `false`: lease lost. */
  async release(documentId: string, leaseToken: string, error: string): Promise<boolean> {
    const { rowCount } = await PG.writeQuery(
      `
        UPDATE documents
        SET locked_by = NULL,
            locked_until = NULL,
            last_error = $3
        WHERE id = $1
          AND locked_by = $2
      `,
      [documentId, leaseToken, truncateError(error)],
    );
    return rowCount === 1;
  }

  /**
   * Lease released after a graceful-shutdown abort, refunding the attempt counted at claim
   * (as review jobs, P5.6). `false`: lease lost.
   */
  async releaseForShutdown(documentId: string, leaseToken: string): Promise<boolean> {
    const { rowCount } = await PG.writeQuery(
      `
        UPDATE documents
        SET locked_by = NULL,
            locked_until = NULL,
            attempts = GREATEST(attempts - 1, 0)
        WHERE id = $1
          AND locked_by = $2
      `,
      [documentId, leaseToken],
    );
    return rowCount === 1;
  }

  /**
   * Gives up on `version` (permanent error or last attempt). Only marks it failed while it is
   * still the current version: a newer version saved meanwhile is not blocked by it.
   * `false`: lease lost.
   */
  async fail(
    documentId: string,
    leaseToken: string,
    version: number,
    error: string,
  ): Promise<boolean> {
    const { rowCount } = await PG.writeQuery(
      `
        UPDATE documents
        SET failed_version = CASE WHEN version = $3 THEN $3 ELSE failed_version END,
            locked_by = NULL,
            locked_until = NULL,
            last_error = $4
        WHERE id = $1
          AND locked_by = $2
      `,
      [documentId, leaseToken, version, truncateError(error)],
    );
    return rowCount === 1;
  }
}

export type DocumentIngestion = Pick<
  DocumentIngestionRepository,
  "claim" | "complete" | "release" | "releaseForShutdown" | "fail"
>;

export const documentIngestionRepository = new DocumentIngestionRepository();
