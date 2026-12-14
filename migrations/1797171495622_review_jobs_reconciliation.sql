-- Up Migration

-- P5.4b: reconciliation of stuck review jobs (src/workers/review-reconciliation.ts).
-- A job whose broker message is gone (relay dead-lettered the outbox row, broker
-- delivery-limit → DLQ, lost queue) stays queued/running forever. PostgreSQL can't see the
-- broker, so "stuck" = no state change for a while: state_changed_at, set by every transition.
--
-- Expand only, deploy-compatible: the running app version neither reads nor writes the new
-- columns (explicit column lists); with old code they only stop moving on transitions, which
-- makes the reconciler re-enqueue sooner (a duplicate message: safe, the claim decides).
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE on review_jobs briefly. now() is STABLE, so the
-- default is a fast default (PG 11+, no table rewrite; existing rows get the ALTER time). The
-- CHECK on the new column and the plain CREATE INDEX scan the table under that lock / a SHARE
-- lock — fine for a lab-sized table; a large one would use NOT VALID + VALIDATE and
-- CREATE INDEX CONCURRENTLY (TS migration, P3.2). Runner sets lock_timeout = 5s.

ALTER TABLE review_jobs
  ADD COLUMN state_changed_at timestamp with time zone NOT NULL DEFAULT now(),
  ADD COLUMN reconcile_count  integer                  NOT NULL DEFAULT 0,
  ADD CONSTRAINT review_jobs_reconcile_count_non_negative CHECK (reconcile_count >= 0);

-- Reconciler: WHERE status IN ('queued','running') AND state_changed_at < now() - T
-- ORDER BY state_changed_at. Non-terminal jobs only: terminal rows (the bulk) stay out.
CREATE INDEX review_jobs_active_state_changed_at_idx
  ON review_jobs (state_changed_at)
  WHERE status IN ('queued', 'running');

-- Down Migration

-- Revert the P5.4b code first (it writes these columns). Drops reconciliation history only.
DROP INDEX review_jobs_active_state_changed_at_idx;
ALTER TABLE review_jobs
  DROP CONSTRAINT review_jobs_reconcile_count_non_negative,
  DROP COLUMN reconcile_count,
  DROP COLUMN state_changed_at;
