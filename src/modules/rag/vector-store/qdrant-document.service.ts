import { randomUUID } from "node:crypto";
import { embeddingService } from "../embedding/embedding.service.ts";
import { getQdrantClient } from "../../../infrastructure/qdrant/qdrant.client.ts";
import type { Schemas } from "@qdrant/js-client-rest";
import type {
  QdrantDocumentPayload,
  UpsertDocumentsResult,
} from "./qdrant.types.ts";

// Collection and vector size come from the embedding model that computes the vectors
// (embeddingService.profile, P7.2): vectors of two models never share a collection.
const BATCH_SIZE = 32;

export interface QdrantDocumentInput {
  documentId: string;
  content: string;
  source: string;
  chunkIndex: number;
}

export class QdrantDocumentService {
  async upsertDocument(document: QdrantDocumentInput): Promise<void> {
    await this.upsertDocuments([document]);
  }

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
            id: randomUUID(),
            vector,
            payload,
          };
        }),
      );

      await getQdrantClient().upsert(embeddingService.profile.collection, {
        wait: true,
        points,
      });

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
    if (vector.length !== expected) {
      throw new Error(
        `Invalid embedding dimensions: expected ${expected}, received ${vector.length}`,
      );
    }

    if (!vector.every(Number.isFinite)) {
      throw new Error("Embedding contains invalid numeric values");
    }
  }
}

export const qdrantDocumentService = new QdrantDocumentService();
