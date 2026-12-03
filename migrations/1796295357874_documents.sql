-- Up Migration

-- P7.4: documents for queue ingestion (claim check: the broker message carries only
-- {documentId, version}; PostgreSQL holds the text and is the source of truth, so the vector
-- collection can be rebuilt from here).
-- State = desired vs achieved: work is pending while version > indexed_version. A redelivered
-- message whose version is already indexed is acked without work (idempotent consumer).
-- New table only: no lock on existing tables; the running app version doesn't touch it.

CREATE TABLE documents (
  id                 uuid                     NOT NULL DEFAULT gen_random_uuid(),
  -- Natural key from the producer (e.g. a repo-relative path): re-ingesting the same source
  -- updates this row instead of creating a duplicate.
  source             text                     NOT NULL,
  content            text                     NOT NULL,
  -- SHA-256 of content (UTF-8), computed by the producer: unchanged content → no new version,
  -- no message. LAB: simplified — the DB checks the length, not that it matches content.
  content_sha256     bytea                    NOT NULL,
  version            integer                  NOT NULL DEFAULT 1,
  -- Last version whose chunks are fully in Qdrant (0 = never indexed).
  indexed_version    integer                  NOT NULL DEFAULT 0,
  -- Describe indexed_version: chunk count and the collection (embedding profile) it went to.
  -- A profile switch (P7.2) makes indexed_collection != the active collection → re-index.
  indexed_chunks     integer,
  indexed_collection text,
  indexed_at         timestamp with time zone,
  -- Version given up on (permanent error or attempts exhausted); cleared by a new version.
  failed_version     integer,
  attempts           integer                  NOT NULL DEFAULT 0,  -- for the current version
  locked_by          text,
  locked_until       timestamp with time zone,
  last_error         text,
  created_at         timestamp with time zone NOT NULL DEFAULT now(),
  updated_at         timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT documents_pkey PRIMARY KEY (id),
  CONSTRAINT documents_source_key UNIQUE (source),
  CONSTRAINT documents_source_valid
    CHECK (length(btrim(source)) > 0 AND length(source) <= 512),
  -- LAB: 1 MB cap — production would store large originals in object storage (claim check
  -- by URL) and keep only metadata here.
  CONSTRAINT documents_content_valid
    CHECK (length(btrim(content)) > 0 AND octet_length(content) <= 1048576),
  CONSTRAINT documents_content_sha256_length CHECK (octet_length(content_sha256) = 32),
  CONSTRAINT documents_version_positive CHECK (version >= 1),
  CONSTRAINT documents_indexed_version_range
    CHECK (indexed_version >= 0 AND indexed_version <= version),
  -- Index description is all-or-nothing and exists exactly once something was indexed.
  CONSTRAINT documents_indexed_complete CHECK (
    (indexed_version = 0) = (indexed_at IS NULL)
    AND (indexed_version = 0) = (indexed_chunks IS NULL)
    AND (indexed_version = 0) = (indexed_collection IS NULL)
  ),
  CONSTRAINT documents_indexed_chunks_positive CHECK (indexed_chunks IS NULL OR indexed_chunks >= 1),
  -- Only a version newer than the indexed one can fail; a failed version is never "current
  -- and indexed" at the same time.
  CONSTRAINT documents_failed_version_range CHECK (
    failed_version IS NULL OR (failed_version > indexed_version AND failed_version <= version)
  ),
  CONSTRAINT documents_attempts_non_negative CHECK (attempts >= 0),
  CONSTRAINT documents_lease_complete CHECK ((locked_by IS NULL) = (locked_until IS NULL))
);

-- No other index: the consumer finds rows by id (pkey), the producer by source (unique).
-- A reconciliation sweep over pending rows (version > indexed_version) would need one —
-- added with the sweep, not before (cf. P5.4b).

-- Down Migration

-- DESTRUCTIVE: drops all documents. Qdrant points stay (orphaned) — delete the collection's
-- points or re-create it. Revert the P7.4 code that reads/writes this table first.
DROP TABLE documents;
