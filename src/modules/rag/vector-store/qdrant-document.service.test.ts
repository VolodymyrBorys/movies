import { beforeEach, describe, expect, it, vi } from "vitest";

// Replaced: the Qdrant client (external I/O) and EmbeddingService (collaborator with its own
// tests). Point IDs, batching, upsert-then-delete order, validation and error typing stay
// real. Client calls are recorded in `calls`; their results come from plain functions (not
// vi.fn), so Vitest doesn't attach handlers to the returned promises.
const { calls, qdrant, embed } = vi.hoisted(() => ({
  calls: [] as Array<{ op: "upsert" | "delete"; collection: string; args: Record<string, unknown> }>,
  qdrant: {
    upsert: (): Promise<unknown> => Promise.resolve({ status: "completed" }),
    delete: (): Promise<unknown> => Promise.resolve({ status: "completed" }),
  },
  embed: { vector: (): number[] => [], inFlight: 0, peak: 0 },
}));

vi.mock("../../../infrastructure/qdrant/qdrant.client.ts", () => ({
  getQdrantClient: () => ({
    upsert: (collection: string, args: Record<string, unknown>): Promise<unknown> => {
      calls.push({ op: "upsert", collection, args });
      return qdrant.upsert();
    },
    delete: (collection: string, args: Record<string, unknown>): Promise<unknown> => {
      calls.push({ op: "delete", collection, args });
      return qdrant.delete();
    },
  }),
}));

// nomic profile → collection "technical_documents_nomic", 768 dims.
vi.mock("../embedding/embedding.service.ts", async () => {
  const { EMBEDDING_PROFILES } = await import("../embedding/embedding-provider.ts");
  return {
    embeddingService: {
      profile: EMBEDDING_PROFILES.ollama,
      // Yields once so concurrent calls overlap; counts the calls in flight.
      embedDocument: async (): Promise<number[]> => {
        embed.inFlight++;
        embed.peak = Math.max(embed.peak, embed.inFlight);
        try {
          await new Promise((resolve) => setImmediate(resolve));
          return embed.vector();
        } finally {
          embed.inFlight--;
        }
      },
    },
  };
});

const { QdrantDocumentService } = await import("./qdrant-document.service.ts");
const { pointIdFor } = await import("./point-id.ts");
const { RagInputError, RagUpstreamError } = await import("../rag.errors.ts");
const { ragStageDuration } = await import("../../../infrastructure/metrics.ts");
const { metricValue } = await import("../../../test/metric-value.ts");
const { EMBEDDING_PROFILES } = await import("../embedding/embedding-provider.ts");

const COLLECTION = EMBEDDING_PROFILES.ollama.collection;
const DIMENSIONS = EMBEDDING_PROFILES.ollama.dimensions;
const DOCUMENT_ID = "0b5d3c3e-7f0e-4c58-9a51-2f7b6f1d9e10";

function chunks(count: number) {
  return Array.from({ length: count }, (_, chunkIndex) => ({
    chunkIndex,
    content: `chunk ${chunkIndex}`,
  }));
}

function input(count: number, documentVersion = 2) {
  return { documentId: DOCUMENT_ID, documentVersion, source: "docs/a.md", chunks: chunks(count) };
}

interface UpsertedPoint {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

function upsertedPoints(): UpsertedPoint[] {
  return calls
    .filter((call) => call.op === "upsert")
    .flatMap((call) => call.args.points as UpsertedPoint[]);
}

class FakeQdrantError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Qdrant answered ${status}`);
    this.name = "ApiError";
    this.status = status;
  }
}

beforeEach(() => {
  calls.length = 0;
  qdrant.upsert = () => Promise.resolve({ status: "completed" });
  qdrant.delete = () => Promise.resolve({ status: "completed" });
  embed.vector = () => Array.from({ length: DIMENSIONS }, () => 0.01);
  embed.inFlight = 0;
  embed.peak = 0;
});

describe("QdrantDocumentService.replaceDocumentChunks", () => {
  it("upserts every chunk under its deterministic ID with the version in the payload", async () => {
    const result = await new QdrantDocumentService().replaceDocumentChunks(input(3));

    const points = upsertedPoints();
    expect(points.map((p) => p.id)).toEqual([0, 1, 2].map((i) => pointIdFor(DOCUMENT_ID, i)));
    expect(points[1]?.payload).toMatchObject({
      documentId: DOCUMENT_ID,
      documentVersion: 2,
      source: "docs/a.md",
      chunkIndex: 1,
      content: "chunk 1",
    });
    expect(calls.every((call) => call.collection === COLLECTION)).toBe(true);
    expect(calls.every((call) => call.args.wait === true)).toBe(true);
    expect(result).toEqual({
      collection: COLLECTION,
      chunkCount: 3,
      pointIds: [0, 1, 2].map((i) => pointIdFor(DOCUMENT_ID, i)),
    });
  });

  it("embeds at most 2 chunks at a time, not a whole batch (Ollama contention, 2026-12-13)", async () => {
    await new QdrantDocumentService().replaceDocumentChunks(input(33));

    expect(embed.peak).toBe(2);
    expect(upsertedPoints().map((p) => p.id)).toEqual(
      Array.from({ length: 33 }, (_, i) => pointIdFor(DOCUMENT_ID, i)),
    );
  });

  it("deletes the document's points of other versions AFTER all upserts", async () => {
    await new QdrantDocumentService().replaceDocumentChunks(input(33));

    // 33 chunks = batches of 32 + 1, then one delete.
    expect(calls.map((call) => call.op)).toEqual(["upsert", "upsert", "delete"]);
    expect(calls[2]?.args.filter).toEqual({
      must: [{ key: "documentId", match: { value: DOCUMENT_ID } }],
      must_not: [{ key: "documentVersion", match: { value: 2 } }],
    });
  });

  it("writes the same points again on a repeat (redelivery is idempotent)", async () => {
    const service = new QdrantDocumentService();
    await service.replaceDocumentChunks(input(2));
    const first = upsertedPoints().map((p) => p.id);
    calls.length = 0;
    await service.replaceDocumentChunks(input(2));

    expect(upsertedPoints().map((p) => p.id)).toEqual(first);
  });

  it.each([
    ["no chunks", { ...input(0) }],
    ["a gap in chunkIndex", { ...input(0), chunks: [{ chunkIndex: 0, content: "a" }, { chunkIndex: 2, content: "b" }] }],
    ["a duplicate chunkIndex", { ...input(0), chunks: [{ chunkIndex: 0, content: "a" }, { chunkIndex: 0, content: "b" }] }],
    ["an empty chunk", { ...input(0), chunks: [{ chunkIndex: 0, content: "  " }] }],
    ["version 0", input(1, 0)],
    ["an empty documentId", { ...input(1), documentId: " " }],
  ])("rejects %s before any write (RagInputError)", async (_name, bad) => {
    await expect(new QdrantDocumentService().replaceDocumentChunks(bad)).rejects.toBeInstanceOf(
      RagInputError,
    );
    expect(calls).toHaveLength(0);
  });

  it.each([
    [503, true],
    [400, false],
  ])("upsert failure %i → RagUpstreamError(index, retryable %s), no delete", async (status, retryable) => {
    qdrant.upsert = () => Promise.reject(new FakeQdrantError(status));

    const error: unknown = await new QdrantDocumentService()
      .replaceDocumentChunks(input(2))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RagUpstreamError);
    expect(error).toMatchObject({ stage: "index", retryable });
    expect(calls.map((call) => call.op)).toEqual(["upsert"]);
  });

  it("delete failure → RagUpstreamError(index); the new chunks are already written", async () => {
    qdrant.delete = () => Promise.reject(new FakeQdrantError(502));

    const error: unknown = await new QdrantDocumentService()
      .replaceDocumentChunks(input(1))
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ name: "RagUpstreamError", stage: "index", retryable: true });
    expect(calls.map((call) => call.op)).toEqual(["upsert", "delete"]);
  });

  it("wrong vector size → permanent RagUpstreamError(embed), nothing written", async () => {
    embed.vector = () => [0.1, 0.2];

    const error: unknown = await new QdrantDocumentService()
      .replaceDocumentChunks(input(1))
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ name: "RagUpstreamError", stage: "embed", retryable: false });
    expect(calls).toHaveLength(0);
  });

  it("cancelled before the write → rethrows the abort as is, nothing written", async () => {
    const controller = new AbortController();
    embed.vector = () => {
      controller.abort(new Error("shutdown"));
      return Array.from({ length: DIMENSIONS }, () => 0.01);
    };

    await expect(
      new QdrantDocumentService().replaceDocumentChunks(input(1), controller.signal),
    ).rejects.toThrow("shutdown");
    expect(calls).toHaveLength(0);
  });
});

describe("QdrantDocumentService.replaceDocumentChunks timing (P7.4 step 5)", () => {
  const writes = (outcome: string) =>
    metricValue(ragStageDuration, { stage: "index", operation: "ingest", outcome }, "_count");

  it("times every Qdrant write as stage index / operation ingest", async () => {
    const before = await writes("ok");

    await new QdrantDocumentService().replaceDocumentChunks(input(33));

    // 2 upsert batches + 1 delete.
    expect(await writes("ok")).toBe(before + 3);
  });

  it("records a failed write as error and still throws the typed error", async () => {
    const before = await writes("error");
    qdrant.delete = () => Promise.reject(new FakeQdrantError(502));

    await expect(new QdrantDocumentService().replaceDocumentChunks(input(1))).rejects.toMatchObject({
      name: "RagUpstreamError",
      stage: "index",
    });
    expect(await writes("error")).toBe(before + 1);
  });
});

describe("QdrantDocumentService.upsertDocuments", () => {
  it("uses deterministic IDs and writes each batch once", async () => {
    await new QdrantDocumentService().upsertDocuments([
      { documentId: "postgresql-internals", chunkIndex: 0, source: "pg", content: "WAL" },
    ]);

    expect(calls.map((call) => call.op)).toEqual(["upsert"]);
    expect(upsertedPoints()[0]?.id).toBe(pointIdFor("postgresql-internals", 0));
  });
});
