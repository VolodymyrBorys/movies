-- Up Migration

-- P12.1: users + server-side sessions (own auth, decisions A1–A4 in docs/progress/auth.md).
-- Prefixed `app_` because the local DB already holds an unrelated `users` table (with FKs from
-- `comments`/`photos`, not part of this project).
-- New tables only: no lock on existing tables; the running app version doesn't touch them
-- (deploy-compatible).

CREATE TABLE app_users (
  id            uuid                     NOT NULL DEFAULT gen_random_uuid(),
  -- Stored normalized (trimmed, lower-case); the CHECK makes a plain UNIQUE case-insensitive.
  -- LAB: simplified — internationalized emails (IDN, Unicode local parts) are not normalized.
  email         text                     NOT NULL,
  -- '$scrypt$ln=..,r=..,p=..$<salt>$<hash>' — params travel with the hash (upgrade on login).
  password_hash text                     NOT NULL,
  role          text                     NOT NULL DEFAULT 'viewer',
  created_at    timestamp with time zone NOT NULL DEFAULT now(),
  -- Disabled users keep their row; disabling deletes their sessions in the same transaction.
  disabled_at   timestamp with time zone,
  CONSTRAINT app_users_pkey PRIMARY KEY (id),
  CONSTRAINT app_users_email_key UNIQUE (email),
  CONSTRAINT app_users_email_normalized CHECK (email = lower(btrim(email))),
  CONSTRAINT app_users_email_shape
    CHECK (char_length(email) BETWEEN 3 AND 254 AND strpos(email, '@') > 1),
  CONSTRAINT app_users_role_valid CHECK (role IN ('admin', 'viewer')),
  CONSTRAINT app_users_password_hash_scrypt CHECK (password_hash LIKE '$scrypt$%')
);

CREATE TABLE app_sessions (
  -- sha256 of the cookie token; the token itself is never stored (a DB dump yields no sessions).
  token_hash   bytea                    NOT NULL,
  user_id      uuid                     NOT NULL,
  created_at   timestamp with time zone NOT NULL DEFAULT now(),
  last_seen_at timestamp with time zone NOT NULL DEFAULT now(),
  -- Absolute expiry; idle expiry = last_seen_at + SESSION_IDLE_TTL (config, checked in SQL).
  -- Idle-expired rows are rejected at once and deleted by the cleanup after expires_at.
  expires_at   timestamp with time zone NOT NULL,
  CONSTRAINT app_sessions_pkey PRIMARY KEY (token_hash),
  CONSTRAINT app_sessions_user_fk FOREIGN KEY (user_id)
    REFERENCES app_users (id) ON DELETE CASCADE,
  CONSTRAINT app_sessions_token_hash_sha256 CHECK (octet_length(token_hash) = 32),
  CONSTRAINT app_sessions_expires_after_created CHECK (expires_at > created_at),
  CONSTRAINT app_sessions_last_seen_after_created CHECK (last_seen_at >= created_at)
);

-- Revoke-all on disable / password change, and the FK cascade on user delete.
CREATE INDEX app_sessions_user_id_idx ON app_sessions (user_id);
-- Cleanup of absolutely expired sessions (worker, batched).
CREATE INDEX app_sessions_expires_at_idx ON app_sessions (expires_at);

-- Down Migration

-- DESTRUCTIVE: drops all users and sessions. Revert the P12 code that reads them first.
DROP TABLE app_sessions;
DROP TABLE app_users;
