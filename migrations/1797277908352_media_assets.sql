-- Up Migration

-- V2: uploaded source videos (owner, 2026-12-14; plan and decisions V2-a…e in
-- docs/learning/current-phase.md). One row per upload attempt; the bytes live in object storage
-- (MinIO bucket movies-media, key uploads/<id>/source), never in PostgreSQL.
-- New table only: no lock on existing tables beyond the FK validation of an empty table; the
-- running app version doesn't touch it (deploy-compatible).
--
-- Lifecycle: uploading (S3 multipart upload open, upload_id set) → uploaded (completed, verified
-- size, video.uploaded in message_outbox in the same transaction) | aborted (by the user or the
-- worker after 24 h without completion) | failed. V3 adds the transcoding states.

CREATE TABLE media_assets (
  id               uuid                     PRIMARY KEY,
  movie_id         uuid                     NOT NULL,
  -- Who started the upload (admin). No cascade: users are disabled, never deleted (P12).
  created_by       uuid                     NOT NULL,
  status           text                     NOT NULL,
  source_key       text                     NOT NULL,
  -- S3 multipart upload id; only while uploading.
  upload_id        text,
  content_type     text                     NOT NULL,
  size_bytes       bigint                   NOT NULL,
  part_size_bytes  integer                  NOT NULL,
  created_at       timestamp with time zone NOT NULL DEFAULT now(),
  -- Set by every status transition (stale-upload cleanup keys on it).
  state_changed_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT media_assets_movie_fk FOREIGN KEY (movie_id)
    REFERENCES movies (id) ON DELETE CASCADE,
  CONSTRAINT media_assets_created_by_fk FOREIGN KEY (created_by)
    REFERENCES app_users (id),
  CONSTRAINT media_assets_source_key_unique UNIQUE (source_key),
  CONSTRAINT media_assets_status_valid
    CHECK (status IN ('uploading', 'uploaded', 'aborted', 'failed')),
  -- V2-e: at most 2 GiB per source file.
  CONSTRAINT media_assets_size_range CHECK (size_bytes > 0 AND size_bytes <= 2147483648),
  -- S3: every part but the last is at least 5 MiB; 64 MiB caps one presigned PUT.
  CONSTRAINT media_assets_part_size_range
    CHECK (part_size_bytes BETWEEN 5242880 AND 67108864),
  CONSTRAINT media_assets_upload_id_iff_uploading
    CHECK ((status = 'uploading') = (upload_id IS NOT NULL))
);

-- One open upload per movie: a double click or a second tab gets the same upload back.
CREATE UNIQUE INDEX media_assets_one_active_upload
  ON media_assets (movie_id) WHERE status = 'uploading';

-- A movie DELETE cascades here by movie_id; also "assets of a movie". (The partial unique index
-- above covers only uploading rows.)
CREATE INDEX media_assets_movie_id_idx ON media_assets (movie_id);

-- Stale-upload cleanup (worker): uploading rows by age.
CREATE INDEX media_assets_uploading_idx
  ON media_assets (state_changed_at) WHERE status = 'uploading';

-- Down Migration

-- DESTRUCTIVE: forgets every upload; the objects stay in the bucket (orphans). Revert the V2
-- code that writes the table first.
DROP TABLE media_assets;
