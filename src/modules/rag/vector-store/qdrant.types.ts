export interface QdrantDocumentInput {
  documentId: string;
  content: string;
  source: string;
  chunkIndex: number;
}

export type QdrantDocumentPayload = {
  documentId: string;
  content: string;
  source: string;
  chunkIndex: number;
  indexedAt: string;
};

/**
 * Payload written by queue ingestion (P7.4). `documentVersion` lets the stale-points delete
 * find chunks of older versions. Search reads only QdrantDocumentPayload's fields, so points
 * written without it (scripts) stay searchable.
 */
export type QdrantIndexedChunkPayload = QdrantDocumentPayload & {
  documentVersion: number;
};

export interface UpsertDocumentsResult {
  upsertedCount: number;
  pointIds: string[];
  batchSize: number;
}

export interface QdrantSearchOptions {
  limit?: number;
  scoreThreshold?: number;
  documentId?: string;
  source?: string;
}

export interface QdrantSearchResult {
  id: string | number;
  score: number;
  payload: QdrantDocumentPayload;
}
