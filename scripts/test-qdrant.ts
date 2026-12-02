// Run: node --env-file-if-exists=.env scripts/test-qdrant.ts
import { getQdrantClient } from "../src/infrastructure/qdrant/qdrant.client.ts";
import { embeddingService } from "../src/modules/rag/embedding/embedding.service.ts";
import { qdrantCollectionService } from "../src/modules/rag/vector-store/qdrant-collection.service.ts";

async function main(): Promise<void> {
  try {
    const qdrantClient = getQdrantClient();

    // 1. Check connection
    const { collections } = await qdrantClient.getCollections();

    console.log("Connected to Qdrant");
    console.log("Existing collections:", collections);

    // 2. Create collection if it does not exist
    await qdrantCollectionService.ensureCollection();

    // 3. Read collection information
    const info = await qdrantClient.getCollection(embeddingService.profile.collection);

    console.log("Collection info:", {
      status: info.status,
      pointsCount: info.points_count,
      vectors: info.config.params.vectors,
    });
  } catch (error) {
    console.error("Qdrant test failed:", error);
    process.exitCode = 1;
  }
}

await main();
