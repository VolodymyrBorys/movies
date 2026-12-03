import { beforeEach, describe, expect, it, vi } from "vitest";

// Replaced: the Qdrant client (external I/O). The collection checks stay real.
const { calls, state } = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; args: unknown[] }>,
  state: { exists: true, payloadSchema: {} as Record<string, unknown>, size: 768 },
}));

vi.mock("../../../infrastructure/qdrant/qdrant.client.ts", () => ({
  getQdrantClient: () => ({
    collectionExists: async (...args: unknown[]) => {
      calls.push({ op: "collectionExists", args });
      return { exists: state.exists };
    },
    createCollection: async (...args: unknown[]) => {
      calls.push({ op: "createCollection", args });
      return true;
    },
    getCollection: async (...args: unknown[]) => {
      calls.push({ op: "getCollection", args });
      return {
        config: { params: { vectors: { size: state.size, distance: "Cosine" } } },
        payload_schema: state.payloadSchema,
      };
    },
    createPayloadIndex: async (...args: unknown[]) => {
      calls.push({ op: "createPayloadIndex", args });
      return { status: "completed" };
    },
  }),
}));

vi.mock("../embedding/embedding.service.ts", async () => {
  const { EMBEDDING_PROFILES } = await import("../embedding/embedding-provider.ts");
  return { embeddingService: { profile: EMBEDDING_PROFILES.ollama } };
});

const { QdrantCollectionService } = await import("./qdrant-collection.service.ts");

beforeEach(() => {
  calls.length = 0;
  state.exists = true;
  state.payloadSchema = {};
  state.size = 768;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("QdrantCollectionService.ensureCollection", () => {
  it("creates the keyword payload index on documentId when it is missing", async () => {
    await new QdrantCollectionService().ensureCollection();

    const create = calls.find((call) => call.op === "createPayloadIndex");
    expect(create?.args).toEqual([
      "technical_documents_nomic",
      { field_name: "documentId", field_schema: "keyword", wait: true },
    ]);
  });

  it("does not touch an existing index", async () => {
    state.payloadSchema = { documentId: { data_type: "keyword", points: 5 } };

    await new QdrantCollectionService().ensureCollection();

    expect(calls.map((call) => call.op)).not.toContain("createPayloadIndex");
  });

  it("still refuses an incompatible collection before creating the index", async () => {
    state.size = 3072;

    await expect(new QdrantCollectionService().ensureCollection()).rejects.toThrow(
      /incompatible vector configuration/,
    );
    expect(calls.map((call) => call.op)).not.toContain("createPayloadIndex");
  });
});
