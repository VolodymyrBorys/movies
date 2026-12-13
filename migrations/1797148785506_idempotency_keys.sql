-- Up Migration

-- P10.7: app-level write idempotency (Idempotency-Key). Decisions: docs/learning/current-phase.md.
-- New table only: no lock on existing tables; the running app version doesn't touch it
-- (deploy-compatible).
--
-- Key-first: the row is inserted as the first statement of the write transaction (a concurrent
-- duplicate waits on the primary key), the outcome is filled by an UPDATE before COMMIT.
-- LAB: simplified — "a committed row always has status_code" is enforced by the app, not by the
-- DB (a CHECK cannot be deferred; a deferred constraint trigger is not worth it here).

CREATE TABLE idempotency_keys (
  user_id          uuid                     NOT NULL,
  key              text                     NOT NULL,
  -- sha256(method + route template + :id + validated body + If-Match): same key, other request → 422.
  request_hash     bytea                    NOT NULL,
  -- Route template, e.g. 'PATCH /v1/movies/:id' — for debugging only, not a metric label source.
  route            text                     NOT NULL,
  -- 2xx only; NULL only inside the owning transaction.
  status_code      smallint,
  -- NULL for 204 (DELETE).
  response_body    jsonb,
  -- Only replayable headers (ETag, Location).
  response_headers jsonb                    NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamp with time zone NOT NULL DEFAULT now(),
  -- TTL comes from app config; an expired row is taken over by the next request with that key.
  expires_at       timestamp with time zone NOT NULL,
  CONSTRAINT idempotency_keys_pkey PRIMARY KEY (user_id, key),
  CONSTRAINT idempotency_keys_user_fk FOREIGN KEY (user_id)
    REFERENCES app_users (id) ON DELETE CASCADE,
  -- Printable ASCII without space, 1–255 chars (the app validates the same before any query).
  CONSTRAINT idempotency_keys_key_shape
    CHECK (char_length(key) BETWEEN 1 AND 255 AND key ~ '^[!-~]+$'),
  CONSTRAINT idempotency_keys_request_hash_sha256 CHECK (octet_length(request_hash) = 32),
  CONSTRAINT idempotency_keys_status_2xx
    CHECK (status_code IS NULL OR status_code BETWEEN 200 AND 299),
  CONSTRAINT idempotency_keys_expires_after_created CHECK (expires_at > created_at)
);

-- Cleanup of expired keys (worker, batched). The FK cascade on user delete uses the PK
-- (user_id is its leading column) — no separate user_id index.
CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys (expires_at);

-- Down Migration

-- DESTRUCTIVE: drops stored outcomes; clients lose replay for keys in flight (≤ TTL).
-- Revert the P10.7 code that writes the table first.
DROP TABLE idempotency_keys;
