import { embeddingService } from "../embedding/embedding.service.ts";
import { getQdrantClient } from "../../../infrastructure/qdrant/qdrant.client.ts";
import type { Schemas } from "@qdrant/js-client-rest";
import { RagInputError, RagUpstreamError, toUpstreamError } from "../rag.errors.ts";
import { timeStage } from "../rag-metrics.ts";
import { mapWithConcurrency } from "../../../utils/map-with-concurrency.ts";
import { pointIdFor } from "./point-id.ts";
import type {
  QdrantDocumentPayload,
  QdrantIndexedChunkPayload,
  UpsertDocumentsResult,
} from "./qdrant.types.ts";

// Collection and vector size come from the embedding model that computes the vectors
// (embeddingService.profile, P7.2): vectors of two models never share a collection.
//
// Point IDs are deterministic (pointIdFor(documentId, chunkIndex), P7.4): writing the same
// chunk twice overwrites one point — upserts are idempotent.
const BATCH_SIZE = 32;

/**
 * Embed calls in flight per document in `replaceDocumentChunks` (queue ingestion).
 * Was the whole batch (32): Ollama serves its queue FIFO and almost serially, so a query
 * embed of search / RAG answer waited behind up to prefetch 2 × 32 = 64 ingestion embeds
 * (search p95 42 → 911 ms, P7.4 contention run). Now at most 2 × 2 = 4 per worker process.
 * Cost: slower ingestion. LAB: simplified — per process, no global (cross-process) bound and
 * no priority for interactive requests; Gemini embeddings never reach this path (stub refuses).
 */
const INGEST_EMBED_CONCURRENCY = 2;

export interface QdrantDocumentInput {
  documentId: string;
  content: string;
  source: string;
  chunkIndex: number;
}

export interface DocumentChunkInput {
  chunkIndex: number;
  content: string;
}

export interface ReplaceDocumentChunksInput {
  /** documents.id (uuid). */
  documentId: string;
  /** documents.version being indexed; stored in every point's payload. */
  documentVersion: number;
  source: string;
  /** All chunks of this version, chunkIndex 0..n-1. */
  chunks: readonly DocumentChunkInput[];
}

export interface ReplaceDocumentChunksResult {
  collection: string;
  chunkCount: number;
  pointIds: string[];
}

export class QdrantDocumentService {
  async upsertDocument(document: QdrantDocumentInput): Promise<void> {
    await this.upsertDocuments([document]);
  }

  /** Direct upsert of hand-made chunks (scripts). Queue ingestion uses replaceDocumentChunks. */
  async upsertDocuments(
    documents: QdrantDocumentInput[],
  ): Promise<UpsertDocumentsResult> {
    if (documents.length === 0) {
      return {
        batchSize: BATCH_SIZE,
        pointIds: [],
        upsertedCount: 0,
      };
    }

    this.validateDocuments(documents);

    const pointIds: string[] = [];
    let inserted = 0;

    for (let offset = 0; offset < documents.length; offset += BATCH_SIZE) {
      const batch = documents.slice(offset, offset + BATCH_SIZE);

      const points: Schemas["PointStruct"][] = await Promise.all(
        batch.map(async (document): Promise<Schemas["PointStruct"]> => {
          const vector = await embeddingService.embedDocument(document.content);

          this.validateVector(vector);

          const payload: QdrantDocumentPayload = {
            documentId: document.documentId,
            content: document.content,
            source: document.source,
            chunkIndex: document.chunkIndex,
            indexedAt: new Date().toISOString(),
          };

          return {
            id: pointIdFor(document.documentId, document.chunkIndex),
            vector,
            payload,
          };
        }),
      );

      await getQdrantClient().upsert(embeddingService.profile.collection, {
        wait: true,
        points,
      });

      pointIds.push(...points.map((point) => String(point.id)));
      inserted += points.length;
    }

    return {
      upsertedCount: inserted,
      pointIds,
      batchSize: BATCH_SIZE,
    };
  }

  /**
   * Makes the collection hold exactly the given chunks for this document (P7.4):
   *   1. upsert every chunk (deterministic IDs: chunk i of the previous version is
   *      overwritten in place),
   *   2. delete this document's points whose documentVersion is not this version — the
   *      chunks the new version no longer has.
   * Upsert first, delete second: search never sees the document missing, at worst (between
   * the two steps) a few extra old chunks. Safe to repeat (redelivery): same IDs, same
   * delete.
   *
   * LAB: simplified — not atomic across batches: if batch 2 fails, batch 1 already holds
   * the new version, mixed with old chunks until a retry completes. Production with very
   * large documents would index into a fresh version and switch an alias/filter instead.
   *
   * Errors: invalid input → RagInputError (permanent); embedding/Qdrant failures →
   * RagUpstreamError with `retryable`; a cancelled `signal` rethrows as is.
   */
  async replaceDocumentChunks(
    input: ReplaceDocumentChunksInput,
    signal?: AbortSignal,
  ): Promise<ReplaceDocumentChunksResult> {
    this.validateReplaceInput(input);

    const { documentId, documentVersion, source, chunks } = input;
    const { collection } = embeddingService.profile;
    const pointIds: string[] = [];

    for (let offset = 0; offset < chunks.length; offset += BATCH_SIZE) {
      const batch = chunks.slice(offset, offset + BATCH_SIZE);
      const indexedAt = new Date().toISOString();

      // Embedding errors arrive typed (RagUpstreamError "embed") from the provider.
      // Bounded (INGEST_EMBED_CONCURRENCY), not the whole batch at once: see the constant.
      const points: Schemas["PointStruct"][] = await mapWithConcurrency(
        batch,
        INGEST_EMBED_CONCURRENCY,
        async (chunk): Promise<Schemas["PointStruct"]> => {
          const vector = await embeddingService.embedDocument(chunk.content, signal);
          this.validateVector(vector);

          const payload: QdrantIndexedChunkPayload = {
            documentId,
            documentVersion,
            content: chunk.content,
            source,
            chunkIndex: chunk.chunkIndex,
            indexedAt,
          };

          return { id: pointIdFor(documentId, chunk.chunkIndex), vector, payload };
        },
      );

      // The Qdrant client has no per-request AbortSignal: check before each write.
      signal?.throwIfAborted();
      await this.indexWrite(signal, async () => {
        await getQdrantClient().upsert(collection, { wait: true, points });
      });

      pointIds.push(...points.map((point) => String(point.id)));
    }

    signal?.throwIfAborted();
    // Needs the payload index on documentId (QdrantCollectionService.ensureCollection),
    // otherwise Qdrant scans the whole collection for the filter.
    await this.indexWrite(signal, async () => {
      await getQdrantClient().delete(collection, {
        wait: true,
        filter: {
          must: [{ key: "documentId", match: { value: documentId } }],
          must_not: [{ key: "documentVersion", match: { value: documentVersion } }],
        },
      });
    });

    return { collection, chunkCount: chunks.length, pointIds };
  }

  /** One Qdrant write of ingestion: span `rag index`, stage metric index/ingest, typed errors. */
  private indexWrite(signal: AbortSignal | undefined, write: () => Promise<void>): Promise<void> {
    return timeStage({ stage: "index", operation: "ingest" }, signal, async () => {
      try {
        await write();
      } catch (error: unknown) {
        throw toUpstreamError("index", error, signal);
      }
    });
  }

  private validateReplaceInput(input: ReplaceDocumentChunksInput): void {
    if (!input.documentId.trim()) {
      throw new RagInputError("documentId cannot be empty");
    }
    if (!input.source.trim()) {
      throw new RagInputError("source cannot be empty");
    }
    if (!Number.isInteger(input.documentVersion) || input.documentVersion < 1) {
      throw new RagInputError("documentVersion must be a positive integer");
    }
    if (input.chunks.length === 0) {
      // Zero chunks would delete every point of the document and index nothing.
      throw new RagInputError("A document needs at least one chunk");
    }
    // 0..n-1 in order: anything else means the caller lost or duplicated a chunk, and the
    // stale delete would keep a wrong set of points.
    for (const [position, chunk] of input.chunks.entries()) {
      if (chunk.chunkIndex !== position) {
        throw new RagInputError(`Chunk at position ${position} has chunkIndex ${chunk.chunkIndex}`);
      }
      if (!chunk.content.trim()) {
        throw new RagInputError(`Chunk ${position} has empty content`);
      }
    }
  }

  private validateDocuments(documents: QdrantDocumentInput[]): void {
    for (const [index, document] of documents.entries()) {
      if (!document.documentId.trim()) {
        throw new Error(`Document at index ${index} has an empty documentId`);
      }

      if (!document.content.trim()) {
        throw new Error(`Document at index ${index} has empty content`);
      }

      if (!document.source.trim()) {
        throw new Error(`Document at index ${index} has an empty source`);
      }

      if (!Number.isInteger(document.chunkIndex) || document.chunkIndex < 0) {
        throw new Error(`Document at index ${index} has an invalid chunkIndex`);
      }
    }
  }

  private validateVector(vector: number[]): void {
    const expected = embeddingService.profile.dimensions;
    // Permanent: the model answers like this every time (wrong profile/model), retrying
    // can't help.
    if (vector.length !== expected) {
      throw new RagUpstreamError(
        "embed",
        `Invalid embedding dimensions: expected ${expected}, received ${vector.length}`,
        { retryable: false },
      );
    }

    if (!vector.every(Number.isFinite)) {
      throw new RagUpstreamError("embed", "Embedding contains invalid numeric values", {
        retryable: false,
      });
    }
  }
}

export const qdrantDocumentService = new QdrantDocumentService();
