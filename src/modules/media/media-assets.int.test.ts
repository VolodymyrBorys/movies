import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../../infrastructure/postgres.ts";
import {
  insertMovie,
  resetState,
  startInfrastructure,
  stopInfrastructure,
} from "../../test/integration-db.ts";
import { runMediaUploadCleanup } from "../../workers/media-upload-cleanup.ts";
import { usersRepository } from "../auth/users.repository.ts";
import { mediaAssetsRepository, type NewUpload } from "./media-assets.repository.ts";

// V2 media_assets against real PostgreSQL (migrated schema): the one-open-upload index, FKs and
// CHECKs, status + outbox in one transaction (exactly one event per completed upload, also under
// a concurrent double complete), and the stale-upload cleanup SQL.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const TEST_PASSWORD_HASH =
  "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MiB = 1024 * 1024;

let userId: string;
let movieId: string;

beforeEach(async () => {
  const user = await usersRepository.createUser({
    email: `uploader-${Math.random().toString(36).slice(2)}@test.io`,
    passwordHash: TEST_PASSWORD_HASH,
    role: "admin",
  });
  userId = user.id;
  movieId = await insertMovie({ createdAt: "2026-12-14T10:00:00.000001Z" });
});

const upload = (id: string, over: Partial<NewUpload> = {}): NewUpload => ({
  id,
  movieId,
  createdBy: userId,
  sourceKey: `uploads/${id}/source`,
  uploadId: `upload-${id.slice(0, 4)}`,
  contentType: "video/mp4",
  sizeBytes: 40 * MiB,
  partSizeBytes: 16 * MiB,
  ...over,
});

const A1 = "a1111111-1111-4111-8111-111111111111";
const A2 = "a2222222-2222-4222-8222-222222222222";

async function outboxEvents(assetId: string) {
  const { rows } = await PG.writeQuery<{ routing_key: string; aggregate_type: string; payload: unknown }>(
    "SELECT routing_key, aggregate_type, payload FROM message_outbox WHERE aggregate_id = $1",
    [assetId],
  );
  return rows;
}

describe("mediaAssetsRepository (real PostgreSQL)", () => {
  it("inserts an uploading row; bigint size comes back as a number", async () => {
    const result = await mediaAssetsRepository.insertUploading(upload(A1));
    expect(result).toMatchObject({ kind: "inserted", asset: { id: A1, status: "uploading", sizeBytes: 40 * MiB } });
    expect(await mediaAssetsRepository.getActiveForMovie(movieId)).toMatchObject({ id: A1 });
  });

  it("one open upload per movie (partial unique index); a finished one does not block a new one", async () => {
    await mediaAssetsRepository.insertUploading(upload(A1));
    expect(await mediaAssetsRepository.insertUploading(upload(A2))).toEqual({ kind: "active_exists" });

    await mediaAssetsRepository.markEnded(A1, "aborted");
    expect((await mediaAssetsRepository.insertUploading(upload(A2))).kind).toBe("inserted");
  });

  it("movie_not_found on the movie FK", async () => {
    const missing = "33333333-3333-4333-8333-333333333333";
    expect(await mediaAssetsRepository.insertUploading(upload(A1, { movieId: missing }))).toEqual({
      kind: "movie_not_found",
    });
  });

  it("CHECKs: size ≤ 2 GiB, part size ≥ 5 MiB", async () => {
    await expect(
      mediaAssetsRepository.insertUploading(upload(A1, { sizeBytes: 2 * 1024 * MiB + 1 })),
    ).rejects.toMatchObject({ code: "23514", constraint: "media_assets_size_range" });
    await expect(
      mediaAssetsRepository.insertUploading(upload(A1, { partSizeBytes: 4 * MiB })),
    ).rejects.toMatchObject({ code: "23514", constraint: "media_assets_part_size_range" });
  });

  it("markUploaded: status and video.uploaded commit together; a second call writes nothing", async () => {
    const inserted = await mediaAssetsRepository.insertUploading(upload(A1));
    if (inserted.kind !== "inserted") throw new Error("setup");

    expect(await mediaAssetsRepository.markUploaded(inserted.asset)).toBe(true);
    expect(await mediaAssetsRepository.markUploaded(inserted.asset)).toBe(false);

    expect(await mediaAssetsRepository.get(A1)).toMatchObject({ status: "uploaded", uploadId: null });
    const events = await outboxEvents(A1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      routing_key: "video.uploaded",
      aggregate_type: "media_asset",
      payload: { schemaVersion: 1, assetId: A1, movieId, sizeBytes: 40 * MiB, sourceKey: `uploads/${A1}/source` },
    });
  });

  it("two concurrent completes: exactly one event (the row lock serialises them)", async () => {
    const inserted = await mediaAssetsRepository.insertUploading(upload(A1));
    if (inserted.kind !== "inserted") throw new Error("setup");

    const results = await Promise.all([
      mediaAssetsRepository.markUploaded(inserted.asset),
      mediaAssetsRepository.markUploaded(inserted.asset),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await outboxEvents(A1)).toHaveLength(1);
  });

  it("abort after uploaded changes nothing; markEnded only from uploading", async () => {
    const inserted = await mediaAssetsRepository.insertUploading(upload(A1));
    if (inserted.kind !== "inserted") throw new Error("setup");
    await mediaAssetsRepository.markUploaded(inserted.asset);

    expect(await mediaAssetsRepository.markEnded(A1, "aborted")).toBe(false);
    expect((await mediaAssetsRepository.get(A1))?.status).toBe("uploaded");
  });

  it("cascades on movie delete", async () => {
    await mediaAssetsRepository.insertUploading(upload(A1));
    await PG.writeQuery("DELETE FROM movies WHERE id = $1", [movieId]);
    expect(await mediaAssetsRepository.get(A1)).toBeNull();
  });
});

describe("runMediaUploadCleanup (real PostgreSQL)", () => {
  it("aborts only uploading rows older than the threshold", async () => {
    const other = await insertMovie({ createdAt: "2026-12-14T10:00:00.000002Z" });
    await mediaAssetsRepository.insertUploading(upload(A1));
    await mediaAssetsRepository.insertUploading(upload(A2, { movieId: other }));
    await PG.writeQuery(
      "UPDATE media_assets SET state_changed_at = now() - interval '25 hours' WHERE id = $1",
      [A1],
    );

    const result = await runMediaUploadCleanup({ pauseBetweenBatchesMs: 0 });

    expect(result).toEqual({ aborted: 1, outcome: "completed" });
    expect(await mediaAssetsRepository.get(A1)).toMatchObject({ status: "aborted", uploadId: null });
    expect((await mediaAssetsRepository.get(A2))?.status).toBe("uploading");
  });
});
