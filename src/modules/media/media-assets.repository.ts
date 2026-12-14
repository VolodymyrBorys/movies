import type { PoolClient } from "pg";
import { PG } from "../../infrastructure/postgres.ts";
import { captureTraceContext } from "../../infrastructure/trace-context.ts";
import { VIDEO_UPLOADED_ROUTING_KEY, type VideoUploadedMessage } from "./media-messages.ts";

// V2 media_assets (migration 1797277908352). Primary only: every read here precedes a write or
// follows one (read-after-write).

export type MediaAssetStatus = "uploading" | "uploaded" | "aborted" | "failed";

export interface MediaAsset {
  id: string;
  movieId: string;
  status: MediaAssetStatus;
  sourceKey: string;
  uploadId: string | null;
  contentType: string;
  sizeBytes: number;
  partSizeBytes: number;
}

interface MediaAssetRow {
  id: string;
  movie_id: string;
  status: MediaAssetStatus;
  source_key: string;
  upload_id: string | null;
  content_type: string;
  // bigint arrives as a string from pg; ≤ 2 GiB by CHECK, so Number() is exact.
  size_bytes: string;
  part_size_bytes: number;
}

const COLUMNS =
  "id, movie_id, status, source_key, upload_id, content_type, size_bytes, part_size_bytes";

function toAsset(row: MediaAssetRow): MediaAsset {
  return {
    id: row.id,
    movieId: row.movie_id,
    status: row.status,
    sourceKey: row.source_key,
    uploadId: row.upload_id,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    partSizeBytes: row.part_size_bytes,
  };
}

const PG_UNIQUE_VIOLATION = "23505";
const PG_FOREIGN_KEY_VIOLATION = "23503";

function pgError(error: unknown, code: string, constraint: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code &&
    "constraint" in error &&
    error.constraint === constraint
  );
}

export interface NewUpload {
  id: string;
  movieId: string;
  createdBy: string;
  sourceKey: string;
  uploadId: string;
  contentType: string;
  sizeBytes: number;
  partSizeBytes: number;
}

export type InsertUploadResult =
  | { kind: "inserted"; asset: MediaAsset }
  | { kind: "active_exists" }
  | { kind: "movie_not_found" };

export const mediaAssetsRepository = {
  async get(id: string): Promise<MediaAsset | null> {
    const { rows } = await PG.writeQuery<MediaAssetRow>(
      `SELECT ${COLUMNS} FROM media_assets WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? null : toAsset(rows[0]);
  },

  async getActiveForMovie(movieId: string): Promise<MediaAsset | null> {
    const { rows } = await PG.writeQuery<MediaAssetRow>(
      `SELECT ${COLUMNS} FROM media_assets WHERE movie_id = $1 AND status = 'uploading'`,
      [movieId],
    );
    return rows[0] === undefined ? null : toAsset(rows[0]);
  },

  /**
   * The partial unique index media_assets_one_active_upload decides a race between two starts
   * for the same movie: the loser gets `active_exists` and reads the winner's row.
   */
  async insertUploading(upload: NewUpload): Promise<InsertUploadResult> {
    try {
      const { rows } = await PG.writeQuery<MediaAssetRow>(
        `
          INSERT INTO media_assets
            (id, movie_id, created_by, status, source_key, upload_id, content_type, size_bytes, part_size_bytes)
          VALUES ($1, $2, $3, 'uploading', $4, $5, $6, $7, $8)
          RETURNING ${COLUMNS}
        `,
        [
          upload.id,
          upload.movieId,
          upload.createdBy,
          upload.sourceKey,
          upload.uploadId,
          upload.contentType,
          upload.sizeBytes,
          upload.partSizeBytes,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error("INSERT media_assets returned no row");
      return { kind: "inserted", asset: toAsset(row) };
    } catch (error) {
      if (pgError(error, PG_UNIQUE_VIOLATION, "media_assets_one_active_upload")) {
        return { kind: "active_exists" };
      }
      if (pgError(error, PG_FOREIGN_KEY_VIOLATION, "media_assets_movie_fk")) {
        return { kind: "movie_not_found" };
      }
      throw error;
    }
  },

  /**
   * uploading → uploaded and `video.uploaded` into message_outbox, in ONE transaction: the event
   * exists iff the status changed. Guarded by `status = 'uploading'`: a concurrent complete or
   * abort that committed first wins, this one returns false and writes nothing.
   */
  async markUploaded(asset: MediaAsset): Promise<boolean> {
    return PG.transaction(async (client) => {
      const { rowCount } = await client.query(
        `
          UPDATE media_assets
          SET status = 'uploaded', upload_id = NULL, state_changed_at = now()
          WHERE id = $1 AND status = 'uploading'
        `,
        [asset.id],
      );
      if (rowCount !== 1) return false;
      await insertVideoUploaded(client, asset);
      return true;
    });
  },

  /** uploading → aborted | failed. False when the row was no longer uploading. */
  async markEnded(id: string, status: "aborted" | "failed"): Promise<boolean> {
    const { rowCount } = await PG.writeQuery(
      `
        UPDATE media_assets
        SET status = $2, upload_id = NULL, state_changed_at = now()
        WHERE id = $1 AND status = 'uploading'
      `,
      [id, status],
    );
    return rowCount === 1;
  },
};

async function insertVideoUploaded(client: PoolClient, asset: MediaAsset): Promise<void> {
  const message: VideoUploadedMessage = {
    schemaVersion: 1,
    assetId: asset.id,
    movieId: asset.movieId,
    sourceKey: asset.sourceKey,
    sizeBytes: asset.sizeBytes,
    contentType: asset.contentType,
  };
  // W3C trace context only (P6.2): one trace API → outbox → broker → (V3) transcoder.
  const traceContext = captureTraceContext();
  await client.query(
    `
      INSERT INTO message_outbox (aggregate_type, aggregate_id, routing_key, payload, trace_context)
      VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
    `,
    [
      "media_asset",
      asset.id,
      VIDEO_UPLOADED_ROUTING_KEY,
      JSON.stringify(message),
      traceContext === null ? null : JSON.stringify(traceContext),
    ],
  );
}
