-- Up Migration

-- P6.2: W3C trace context (propagation carrier: traceparent/tracestate) captured in the
-- POST transaction; the relay restores it as the parent of the publish span.
-- Expand-only: nullable, no default → catalog-only change, no table rewrite (PG 11+).
-- Running app version is unaffected: its INSERT and relay SELECT name columns explicitly.
-- Locks: ACCESS EXCLUSIVE on message_outbox for the duration of this transaction; relay
-- claims queue behind it briefly. Runner sets lock_timeout = 5s (fails instead of stalling).
-- CHECK is NOT VALID: no scan under ACCESS EXCLUSIVE; existing rows are all NULL anyway,
-- new/updated rows are checked. LAB: simplified — production would VALIDATE CONSTRAINT in a
-- separate migration (SHARE UPDATE EXCLUSIVE, doesn't block writes).

ALTER TABLE message_outbox ADD COLUMN trace_context jsonb;

ALTER TABLE message_outbox
  ADD CONSTRAINT message_outbox_trace_context_object
  CHECK (trace_context IS NULL OR jsonb_typeof(trace_context) = 'object') NOT VALID;

-- Down Migration

-- Loses stored trace context only (messages stay deliverable). Revert the P6.2 code that
-- writes/reads the column first, otherwise its INSERT/SELECT fail.
ALTER TABLE message_outbox DROP CONSTRAINT message_outbox_trace_context_object;
ALTER TABLE message_outbox DROP COLUMN trace_context;
