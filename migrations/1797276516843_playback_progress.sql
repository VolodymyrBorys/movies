-- Up Migration

-- V1.6: server-side watch progress (owner, 2026-12-14). One row per (user, movie), written by
-- heartbeats from the player (PUT /v1/movies/:id/progress, ~every 15 s while playing).
-- New table only: no lock on existing tables beyond the FK validation of an empty table; the
-- running app version doesn't touch it (deploy-compatible).
--
-- Out-of-order heartbeats: the app writes only if the session differs or seq grows
-- (ON CONFLICT ... DO UPDATE ... WHERE). A client clock is never compared: a device whose
-- clock runs ahead would block every other device.
--
-- No indexed column changes on a heartbeat (only position/duration/session/seq/updated_at), so
-- updates can be HOT when the page has free space — to be measured (n_tup_hot_upd), no
-- fillfactor set up front.

CREATE TABLE playback_progress (
  user_id          uuid                     NOT NULL,
  movie_id         uuid                     NOT NULL,
  position_seconds double precision         NOT NULL,
  duration_seconds double precision         NOT NULL,
  -- One per opened player; a new session always takes over.
  session_id       uuid                     NOT NULL,
  -- Grows per heartbeat within a session.
  seq              bigint                   NOT NULL,
  updated_at       timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT playback_progress_pkey PRIMARY KEY (user_id, movie_id),
  CONSTRAINT playback_progress_user_fk FOREIGN KEY (user_id)
    REFERENCES app_users (id) ON DELETE CASCADE,
  CONSTRAINT playback_progress_movie_fk FOREIGN KEY (movie_id)
    REFERENCES movies (id) ON DELETE CASCADE,
  CONSTRAINT playback_progress_duration_range
    CHECK (duration_seconds > 0 AND duration_seconds <= 86400),
  CONSTRAINT playback_progress_position_range
    CHECK (position_seconds >= 0 AND position_seconds <= duration_seconds),
  CONSTRAINT playback_progress_seq_nonneg CHECK (seq >= 0)
);

-- A movie DELETE cascades here by movie_id: without this index every movie delete would scan
-- the whole table. The user cascade uses the PK (user_id is its leading column).
CREATE INDEX playback_progress_movie_id_idx ON playback_progress (movie_id);

-- Down Migration

-- DESTRUCTIVE: all watch progress is lost. Revert the V1.6 code that writes the table first.
DROP TABLE playback_progress;
