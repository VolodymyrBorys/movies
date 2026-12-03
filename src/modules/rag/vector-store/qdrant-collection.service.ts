import { getQdrantClient } from "../../../infrastructure/qdrant/qdrant.client.ts";
import { embeddingService } from "../embedding/embedding.service.ts";
import type { EmbeddingProfile } from "../embedding/embedding-provider.ts";

const DISTANCE = "Cosine" as const;
const DOCUMENT_ID_FIELD = "documentId";

export class QdrantCollectionService {
  /**
   * Creates the collection of the given embedding profile (default: the configured
   * provider) and checks that an existing one has the same size and distance — the guard
   * against writing one model's vectors into another model's collection.
   */
  async ensureCollection(
    profile: EmbeddingProfile = embeddingService.profile,
  ): Promise<void> {
    const { collection, dimensions } = profile;
    const { exists } = await getQdrantClient().collectionExists(collection);

    if (!exists) {
      await getQdrantClient().createCollection(collection, {
        vectors: {
          size: dimensions,
          distance: DISTANCE,
        },
      });

      console.log(`Collection "${collection}" created`);
    }

    const info = await getQdrantClient().getCollection(collection);

    const vectors = info.config.params.vectors ?? {};

    if (
      !("size" in vectors) ||
      vectors.size !== dimensions ||
      vectors.distance !== DISTANCE
    ) {
      throw new Error(
        `Collection "${collection}" has incompatible vector configuration`,
      );
    }

    // P7.4: ingestion deletes a document's stale points by filter on documentId; without a
    // payload index Qdrant evaluates that filter over every point. Created once (keyword =
    // exact match), checked through the collection info so re-runs don't rewrite it.
    if (!info.payload_schema?.[DOCUMENT_ID_FIELD]) {
      await getQdrantClient().createPayloadIndex(collection, {
        field_name: DOCUMENT_ID_FIELD,
        field_schema: "keyword",
        wait: true,
      });
      console.log(`Payload index "${DOCUMENT_ID_FIELD}" created on "${collection}"`);
    }
  }
}

export const qdrantCollectionService = new QdrantCollectionService();
