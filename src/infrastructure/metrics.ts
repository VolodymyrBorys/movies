import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from "prom-client";
import type { Request, Response, NextFunction } from "express";
import { RATE_LIMITED_ROUTES } from "../config/rate-limit.ts";
import {
  AGENT_MODEL_CALL_OUTCOMES,
  AGENT_STOP_REASONS,
  AGENT_TOOL_CALL_OUTCOMES,
  AGENT_TOOL_NAMES,
} from "../modules/agent/agent-labels.ts";

export const metricsRegistry = new Registry();

metricsRegistry.setDefaultLabels({
  service: "movies-api",
});

// ---------------------------------------------------------------------------
// Application metrics. Label values are fixed enums — never IDs, URLs or input.
// ---------------------------------------------------------------------------

/** Read path of a cache: hit, miss, or error (Redis failed → PostgreSQL fallback). */
export const cacheRequestsTotal = new Counter({
  name: "cache_requests_total",
  help: "Cache lookups by result (error = cache unavailable, served from PostgreSQL)",
  labelNames: ["cache", "result"] as const,
  registers: [metricsRegistry],
});

/** Cache label values of cache_requests_total (pre-created below). */
export const CACHE_NAMES = ["movies_list", "movies_board"] as const;
export type CacheName = (typeof CACHE_NAMES)[number];

/**
 * Board moves: digits after the decimal point of the rank a positioned move wrote. Repeated
 * drops into one gap add ~1 digit per 3.3 moves; a long tail means a column needs a rebalance
 * (not implemented) before ranks outgrow the board cursor (~340 characters, board-cursor.ts).
 */
export const moviesRankScale = new Histogram({
  name: "movies_rank_scale",
  help: "Fractional digits of the rank written by a board move",
  buckets: [0, 1, 2, 4, 8, 16, 32, 64, 128, 256],
  registers: [metricsRegistry],
});

export type OutboxEventResult =
  | "processed"
  | "retry_scheduled"
  | "dead_lettered"
  | "reschedule_failed";

/**
 * Outcome per claimed outbox event. In-process counter: resets on restart, so alert on
 * increase(), not on the absolute value.
 */
export const outboxEventsTotal = new Counter({
  name: "outbox_events_total",
  help: "Outbox events handled by the worker, by result",
  labelNames: ["result"] as const,
  registers: [metricsRegistry],
});

/** Only non-empty batches are observed, so idle 1 s polls don't drown the distribution. */
export const outboxBatchDuration = new Histogram({
  name: "outbox_batch_duration_seconds",
  help: "Duration of non-empty outbox batches (claim + handle + mark)",
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

export const outboxPendingEvents = new Gauge({
  name: "outbox_pending_events",
  help: "Outbox events not yet processed or dead-lettered (sampled by the worker)",
  registers: [metricsRegistry],
});

export const outboxOldestPendingAge = new Gauge({
  name: "outbox_oldest_pending_age_seconds",
  help: "Age of the oldest pending outbox event since created_at (sampled by the worker)",
  registers: [metricsRegistry],
});

// Pre-create every known series at 0. A labelled counter series otherwise appears only on
// its first inc(), and increase()/rate() cannot see the jump from "absent" to 1 — the
// first dead-lettered event would never fire OutboxDeadLetters.
for (const cache of CACHE_NAMES) {
  for (const result of ["hit", "miss", "error"] as const) {
    cacheRequestsTotal.inc({ cache, result }, 0);
  }
}
for (const result of [
  "processed",
  "retry_scheduled",
  "dead_lettered",
  "reschedule_failed",
] as const satisfies readonly OutboxEventResult[]) {
  outboxEventsTotal.inc({ result }, 0);
}

// --- Outbox retention (P3.1c): worker process, both outbox tables ------------
// Value lists mirror src/workers/outbox-retention.ts (kept literal, see the note below).

export const OUTBOX_RETENTION_TABLES = ["cache_invalidation_outbox", "message_outbox"] as const;
export type OutboxRetentionTable = (typeof OUTBOX_RETENTION_TABLES)[number];

export const OUTBOX_RETENTION_OUTCOMES = [
  "completed", // last batch was not full (rows locked by a concurrent run are left to it)
  "budget_exhausted", // time budget used up with full batches still coming; next run continues
  "stopped", // shutdown requested between batches
  "error", // a batch failed; rows already deleted stay deleted
] as const;
export type OutboxRetentionOutcome = (typeof OUTBOX_RETENTION_OUTCOMES)[number];

export const outboxRetentionDeletedTotal = new Counter({
  name: "outbox_retention_deleted_total",
  help: "Outbox rows deleted by retention (done rows older than the retention period)",
  labelNames: ["table"] as const,
  registers: [metricsRegistry],
});

export const outboxRetentionRunsTotal = new Counter({
  name: "outbox_retention_runs_total",
  help: "Outbox retention runs per table, by outcome",
  labelNames: ["table", "outcome"] as const,
  registers: [metricsRegistry],
});

/**
 * Whole run per table, including the final "nothing left" batch — without an index on the
 * done column that batch scans the retention window (P3.1c), so this is the signal for
 * adding one.
 */
export const outboxRetentionDuration = new Histogram({
  name: "outbox_retention_duration_seconds",
  help: "Duration of an outbox retention run per table",
  labelNames: ["table"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [metricsRegistry],
});

for (const table of OUTBOX_RETENTION_TABLES) {
  outboxRetentionDeletedTotal.inc({ table }, 0);
  for (const outcome of OUTBOX_RETENTION_OUTCOMES) {
    outboxRetentionRunsTotal.inc({ table, outcome }, 0);
  }
}

// --- Auth (P12.6) -------------------------------------------------------------
// Outcome only, never the reason: /v1/metrics is reachable without auth, and a counter split
// by unknown_user / wrong_password would let an attacker test whether an email exists by
// watching which series moves (enumeration, threat T3). Reasons are in the logs only.
// Rate-limited logins are in rate_limit_decisions_total{route="auth_login"}.
export const AUTH_LOGIN_OUTCOMES = ["success", "failure"] as const;
export type AuthLoginOutcome = (typeof AUTH_LOGIN_OUTCOMES)[number];

export const authLoginsTotal = new Counter({
  name: "auth_logins_total",
  help: "Login attempts that reached the credential check, by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

for (const outcome of AUTH_LOGIN_OUTCOMES) authLoginsTotal.inc({ outcome }, 0);

// Session cleanup (worker, P12.6): same run outcomes as outbox retention.
export const authSessionsCleanupDeletedTotal = new Counter({
  name: "auth_sessions_cleanup_deleted_total",
  help: "Expired sessions deleted by the worker's cleanup (past their absolute expiry)",
  registers: [metricsRegistry],
});

export const authSessionsCleanupRunsTotal = new Counter({
  name: "auth_sessions_cleanup_runs_total",
  help: "Session cleanup runs by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

authSessionsCleanupDeletedTotal.inc(0);
for (const outcome of OUTBOX_RETENTION_OUTCOMES) authSessionsCleanupRunsTotal.inc({ outcome }, 0);

// --- Write idempotency (P10.7) ---------------------------------------------------
// Only requests that carried an Idempotency-Key. A duplicate that timed out waiting for an
// in-flight original (lock_timeout → 503 RESOURCE_LOCKED) is not counted here: it shows up
// in http_requests_total as a 503 on the route.
export const IDEMPOTENCY_ROUTES = ["movies_create", "movies_update", "movies_delete"] as const;
export type IdempotencyRoute = (typeof IDEMPOTENCY_ROUTES)[number];

export const IDEMPOTENCY_OUTCOMES = [
  "executed", // first request: written and its 2xx outcome stored with the key
  "replayed", // a stored outcome was returned, nothing written
  "not_stored", // the request ended without a 2xx (404/412): key released, nothing written
  "key_reused", // same key, different request → 422
] as const;
export type IdempotencyOutcome = (typeof IDEMPOTENCY_OUTCOMES)[number];

export const idempotencyRequestsTotal = new Counter({
  name: "idempotency_requests_total",
  help: "Write requests with an Idempotency-Key, by route and outcome",
  labelNames: ["route", "outcome"] as const,
  registers: [metricsRegistry],
});

for (const route of IDEMPOTENCY_ROUTES) {
  for (const outcome of IDEMPOTENCY_OUTCOMES) idempotencyRequestsTotal.inc({ route, outcome }, 0);
}

// --- Watch progress (V1.6) ---------------------------------------------------------
// One count per PUT /v1/movies/:id/progress that reached the database. `stale` = a heartbeat
// older than the stored one of the same session (dropped by the upsert's WHERE): a rising share
// means retries or reordered requests. Rate ≈ viewers / 15 s.
export const PLAYBACK_PROGRESS_OUTCOMES = ["written", "stale", "not_found"] as const;

export const playbackProgressWritesTotal = new Counter({
  name: "playback_progress_writes_total",
  help: "Watch progress heartbeats by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

for (const outcome of PLAYBACK_PROGRESS_OUTCOMES) playbackProgressWritesTotal.inc({ outcome }, 0);

// --- Video uploads (V2) -------------------------------------------------------------
// Upload lifecycle events on the API. `incomplete` = complete was called with parts missing or
// sizes off (409); `lost` = the multipart upload vanished in object storage and no object exists
// (e.g. MinIO's stale-upload expiry) → the row is marked failed.
export const MEDIA_UPLOAD_EVENTS = [
  "started",
  "resumed",
  "completed",
  "aborted",
  "incomplete",
  "lost",
] as const;
export type MediaUploadEvent = (typeof MEDIA_UPLOAD_EVENTS)[number];

export const mediaUploadsTotal = new Counter({
  name: "media_uploads_total",
  help: "Video upload lifecycle events on the API",
  labelNames: ["event"] as const,
  registers: [metricsRegistry],
});

for (const event of MEDIA_UPLOAD_EVENTS) mediaUploadsTotal.inc({ event }, 0);

// The API's own object-storage calls (part bytes never pass through the API). outcome:
// ok | unavailable (no answer / 5xx → 503 to the client) | error (an S3 answer, e.g. AccessDenied).
export const mediaStorageRequestDuration = new Histogram({
  name: "media_storage_request_duration_seconds",
  help: "Object storage calls made by the API for uploads, by operation and outcome",
  labelNames: ["operation", "outcome"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

// Stale-upload cleanup (worker, V2): uploading rows older than 24 h → aborted. Same run outcomes
// as outbox retention.
export const mediaUploadCleanupAbortedTotal = new Counter({
  name: "media_upload_cleanup_aborted_total",
  help: "Stale uploads (uploading > 24 h) marked aborted by the worker",
  registers: [metricsRegistry],
});

export const mediaUploadCleanupRunsTotal = new Counter({
  name: "media_upload_cleanup_runs_total",
  help: "Stale-upload cleanup runs by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

mediaUploadCleanupAbortedTotal.inc(0);
for (const outcome of OUTBOX_RETENTION_OUTCOMES) mediaUploadCleanupRunsTotal.inc({ outcome }, 0);

// Expired-key cleanup (worker, P10.7 d): same run outcomes as outbox retention.
export const idempotencyKeysCleanupDeletedTotal = new Counter({
  name: "idempotency_keys_cleanup_deleted_total",
  help: "Expired idempotency keys deleted by the worker's cleanup",
  registers: [metricsRegistry],
});

export const idempotencyKeysCleanupRunsTotal = new Counter({
  name: "idempotency_keys_cleanup_runs_total",
  help: "Idempotency key cleanup runs by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

idempotencyKeysCleanupDeletedTotal.inc(0);
for (const outcome of OUTBOX_RETENTION_OUTCOMES) idempotencyKeysCleanupRunsTotal.inc({ outcome }, 0);

// --- Review job reconciliation (worker, P5.4b) ------------------------------------
// Any increase means a review job lost its broker message (or waited behind a backlog longer
// than the staleness threshold): look at the DLQ, the relay's dead-lettered outbox rows and
// the queue backlog. Same run outcomes as outbox retention.
export const REVIEW_RECONCILIATION_ACTIONS = [
  "requeued", // new review.requested written to message_outbox, job back to queued
  "failed", // re-enqueue limit reached: job failed, a new POST may create a new one
] as const;
export type ReviewReconciliationAction = (typeof REVIEW_RECONCILIATION_ACTIONS)[number];

export const reviewReconciliationTotal = new Counter({
  name: "review_reconciliation_total",
  help: "Stuck review jobs handled by the worker's reconciliation, by action",
  labelNames: ["action"] as const,
  registers: [metricsRegistry],
});

export const reviewReconciliationRunsTotal = new Counter({
  name: "review_reconciliation_runs_total",
  help: "Review job reconciliation runs by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

for (const action of REVIEW_RECONCILIATION_ACTIONS) reviewReconciliationTotal.inc({ action }, 0);
for (const outcome of OUTBOX_RETENTION_OUTCOMES) reviewReconciliationRunsTotal.inc({ outcome }, 0);

// --- Worker process (P5.5): message_outbox relay and review consumer ---------
// Recorded only in the worker (service="movies-worker"); the API exposes them at 0.
// Value lists mirror src/workers/outbox-relay.ts and src/workers/review-handler.ts (kept
// literal here so infrastructure doesn't import workers; those files type-check against them).

export const MESSAGE_OUTBOX_PUBLISH_RESULTS = [
  "published",
  "returned",
  "publish_failed",
  "timeout",
] as const;
export type MessageOutboxPublishResult = (typeof MESSAGE_OUTBOX_PUBLISH_RESULTS)[number];

/** Broker answer per publish attempt (one claimed row = one attempt). */
export const messageOutboxPublishTotal = new Counter({
  name: "message_outbox_publish_total",
  help: "Outbox relay publish attempts by broker result",
  labelNames: ["result"] as const,
  registers: [metricsRegistry],
});

export const MESSAGE_OUTBOX_EVENT_RESULTS = [
  "published", // confirmed AND marked published
  "retry_scheduled",
  "dead_lettered",
  "lease_lost", // guarded UPDATE matched no row (incl. confirmed but not marked)
  "db_error", // mark/reschedule UPDATE failed; the lease expires and the row is retried
] as const;
export type MessageOutboxEventResult = (typeof MESSAGE_OUTBOX_EVENT_RESULTS)[number];

/** What the relay recorded in PostgreSQL per claimed row. Alert on increase(). */
export const messageOutboxEventsTotal = new Counter({
  name: "message_outbox_events_total",
  help: "Outbox relay outcome per claimed message, by result",
  labelNames: ["result"] as const,
  registers: [metricsRegistry],
});

export const messageOutboxPendingMessages = new Gauge({
  name: "message_outbox_pending_messages",
  help: "message_outbox rows not yet published or dead-lettered (sampled by the relay)",
  registers: [metricsRegistry],
});

export const messageOutboxOldestPendingAge = new Gauge({
  name: "message_outbox_oldest_pending_age_seconds",
  help: "Age of the oldest pending message_outbox row since created_at (sampled by the relay)",
  registers: [metricsRegistry],
});

/** State, not a counter: survives restarts and stays > 0 until an operator re-queues. */
export const messageOutboxDeadLetteredMessages = new Gauge({
  name: "message_outbox_dead_lettered_messages",
  help: "message_outbox rows dead-lettered by the relay and never published (sampled)",
  registers: [metricsRegistry],
});

export const messageOutboxBacklogRefreshedAt = new Gauge({
  name: "message_outbox_backlog_last_refresh_timestamp_seconds",
  help: "Unix time of the last successful message_outbox backlog sample",
  registers: [metricsRegistry],
});

export const REVIEW_DELIVERY_OUTCOMES = [
  "succeeded",
  "superseded",
  "duplicate",
  "job_missing",
  "invalid_message",
  "failed",
  "exhausted",
  "retry_scheduled",
  "lease_busy",
  "lease_lost",
  "infrastructure_retry",
  "requeued",
  "shutdown_released", // generation aborted by a graceful shutdown: attempt refunded, requeued
  "handler_threw", // bug path in the consumer: requeued after a pause
] as const;
export type ReviewDeliveryOutcome = (typeof REVIEW_DELIVERY_OUTCOMES)[number];

export const reviewDeliveriesTotal = new Counter({
  name: "review_deliveries_total",
  help: "review.requested deliveries handled by the review consumer, by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

/**
 * Wall time of one generator call (incl. its in-process retries), for stub, fake and real
 * Gemini alike — the fake generator bypasses rag_stage_duration_seconds.
 */
export const reviewGenerationDuration = new Histogram({
  name: "review_generation_duration_seconds",
  help: "Review generator call duration by outcome",
  labelNames: ["outcome"] as const,
  // Up to the 90 s generation deadline.
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60, 90],
  registers: [metricsRegistry],
});

for (const result of MESSAGE_OUTBOX_PUBLISH_RESULTS) messageOutboxPublishTotal.inc({ result }, 0);
for (const result of MESSAGE_OUTBOX_EVENT_RESULTS) messageOutboxEventsTotal.inc({ result }, 0);
for (const outcome of REVIEW_DELIVERY_OUTCOMES) reviewDeliveriesTotal.inc({ outcome }, 0);
for (const outcome of ["ok", "error"] as const) reviewGenerationDuration.zero({ outcome });

// Live review text (2026-12-13, src/modules/reviews/review-stream.ts + review-events.ts).
// Worker side: appends to the per-job Redis Stream. skipped = Redis not connected.
export const REVIEW_STREAM_PUBLISH_OUTCOMES = ["ok", "error", "skipped"] as const;
export type ReviewStreamPublishOutcome = (typeof REVIEW_STREAM_PUBLISH_OUTCOMES)[number];

export const reviewStreamPublishTotal = new Counter({
  name: "review_stream_publish_total",
  help: "Appends of live review text to Redis Streams (worker), by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

// API side: SSE sessions of GET /v1/review-events/:id.
export const REVIEW_STREAM_SESSION_OUTCOMES = [
  "done", // terminal job state sent (from PostgreSQL)
  "not_found", // job missing (before or during the stream)
  "cap", // closed at the per-connection time cap; EventSource reconnects with Last-Event-ID
  "client_closed", // the client went away
  "shutdown", // API shutting down
  "busy", // refused: too many open streams in this process (503, no stream)
] as const;
export type ReviewStreamSessionOutcome = (typeof REVIEW_STREAM_SESSION_OUTCOMES)[number];

export const reviewStreamSessionsTotal = new Counter({
  name: "review_stream_sessions_total",
  help: "Live review text SSE sessions by how they ended",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

export const reviewStreamConnections = new Gauge({
  name: "review_stream_connections",
  help: "Open live review text SSE connections in this process",
  registers: [metricsRegistry],
});

// Redis read failures while tailing (the stream degrades to PostgreSQL checks only).
export const reviewStreamReadErrorsTotal = new Counter({
  name: "review_stream_read_errors_total",
  help: "Failed Redis reads of live review text (API)",
  registers: [metricsRegistry],
});

// --- Live board (B1, 2026-12-14): outbox handler → Redis Stream movies:board:events ---------
// Published by the cache-invalidation worker (runs in every API process). Failures are not
// counted here: they retry through the outbox (outbox_events_total{result="retry_scheduled"}).
export const BOARD_EVENT_TYPES = ["upsert", "removed"] as const;

export const boardEventsPublishedTotal = new Counter({
  name: "board_events_published_total",
  help: "Board change events appended to the Redis Stream, by type",
  labelNames: ["type"] as const,
  registers: [metricsRegistry],
});

// now() of the claim transaction − outbox row created_at (= start of the write transaction, a
// little before its commit): write → handler pickup (poll interval 1 s + backlog); the append
// follows within milliseconds. Both timestamps come from PostgreSQL: no pod clock skew.
export const boardEventLagSeconds = new Histogram({
  name: "board_event_lag_seconds",
  help: "Delay from the movie write (outbox row created_at) to the claim that publishes its board event",
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 5, 10, 30, 60],
  registers: [metricsRegistry],
});

for (const type of BOARD_EVENT_TYPES) boardEventsPublishedTotal.inc({ type }, 0);

// B2: GET /v1/board-events (SSE), API side.
export const BOARD_SSE_SESSION_OUTCOMES = [
  "lifetime", // closed at the per-connection lifetime; the client reconnects with Last-Event-ID
  "client_closed", // the client went away
  "reset", // the client must reload the board (reason in board_sse_resets_total)
  "slow", // closed: too much buffered for a client that doesn't read
  "shutdown", // the API process is stopping
  "busy", // 503 before the stream: per-process connection cap
  "unavailable", // 503 before the stream: Redis unreachable
] as const;
export type BoardSseSessionOutcome = (typeof BOARD_SSE_SESSION_OUTCOMES)[number];

export const boardSseSessionsTotal = new Counter({
  name: "board_sse_sessions_total",
  help: "Live board SSE sessions by how they ended",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

export const BOARD_SSE_RESET_REASONS = ["trimmed", "ahead", "too_far", "redis_reconnect", "catchup_failed"] as const;

export const boardSseResetsTotal = new Counter({
  name: "board_sse_resets_total",
  help: "Live board streams told to reload the board instead of resuming, by reason",
  labelNames: ["reason"] as const,
  registers: [metricsRegistry],
});

export const boardSseEventsSentTotal = new Counter({
  name: "board_sse_events_sent_total",
  help: "Board events written to live board SSE connections (one per connection)",
  registers: [metricsRegistry],
});

export const boardSseConnections = new Gauge({
  name: "board_sse_connections",
  help: "Open live board SSE connections in this process",
  registers: [metricsRegistry],
});

for (const outcome of BOARD_SSE_SESSION_OUTCOMES) boardSseSessionsTotal.inc({ outcome }, 0);
for (const reason of BOARD_SSE_RESET_REASONS) boardSseResetsTotal.inc({ reason }, 0);
boardSseEventsSentTotal.inc(0);

for (const outcome of REVIEW_STREAM_PUBLISH_OUTCOMES) reviewStreamPublishTotal.inc({ outcome }, 0);
for (const outcome of REVIEW_STREAM_SESSION_OUTCOMES) reviewStreamSessionsTotal.inc({ outcome }, 0);
reviewStreamReadErrorsTotal.inc(0);

// --- RAG -------------------------------------------------------------------
// Stage values mirror RagStage in src/modules/rag/rag.errors.ts (kept literal here so
// infrastructure doesn't import modules).

export type RagMetricStage = "embed" | "search" | "generate" | "index";
/** cancelled = the caller's signal aborted (deadline, client disconnect or shutdown). */
export type RagStageOutcome = "ok" | "error" | "cancelled";
export type RagGenerationAttemptOutcome =
  | "ok"
  | "retryable_error"
  | "error"
  | "timeout"
  | "cancelled";
export type RagTokenType = "prompt" | "output" | "thoughts";
/** What a Gemini generation is for, so the cost of movie reviews is visible apart from RAG. */
export type RagGenerationOperation = "answer" | "review";
/**
 * retrieval = query embed/search (shared by search and answer); generate = answer | review;
 * ingest = document embed + Qdrant writes (`index`) of queue ingestion (P7.4), kept apart so
 * ingestion load doesn't move the query-time embed latency.
 */
export type RagStageOperation = "retrieval" | "ingest" | RagGenerationOperation;

const RAG_STAGE_OUTCOMES = ["ok", "error", "cancelled"] as const satisfies readonly RagStageOutcome[];
const RAG_GENERATION_OPERATIONS = ["answer", "review"] as const satisfies readonly RagGenerationOperation[];
// Only the combinations that exist; pre-created below.
const RAG_STAGE_SERIES = [
  ["embed", "retrieval"],
  ["search", "retrieval"],
  ["embed", "ingest"],
  ["index", "ingest"],
  ["generate", "answer"],
  ["generate", "review"],
] as const satisfies ReadonlyArray<readonly [RagMetricStage, RagStageOperation]>;

/**
 * Wall time per pipeline stage. generate includes retries and backoff, so it is what the
 * caller waited for. Buckets go to 60 s: Gemini latency is unknown (never measured) and
 * the HTTP histogram stops at 5 s.
 */
export const ragStageDuration = new Histogram({
  name: "rag_stage_duration_seconds",
  help: "Duration of RAG pipeline stages (embed, search, generate, index) by operation and outcome",
  labelNames: ["stage", "operation", "outcome"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60],
  registers: [metricsRegistry],
});

export const ragGenerationSkippedTotal = new Counter({
  name: "rag_generation_skipped_total",
  help: "Answers returned without calling Gemini because the retrieved context was empty",
  registers: [metricsRegistry],
});

/** One per Gemini generateContent call; retries = everything except the final attempt. */
export const ragGenerationAttemptsTotal = new Counter({
  name: "rag_generation_attempts_total",
  help: "Gemini generation attempts by operation and outcome",
  labelNames: ["operation", "outcome"] as const,
  registers: [metricsRegistry],
});

/** From Gemini usageMetadata; thoughts are billed as output on thinking models. */
export const ragTokensTotal = new Counter({
  name: "rag_tokens_total",
  help: "Gemini generation tokens by operation and type (from response usage metadata)",
  labelNames: ["operation", "type"] as const,
  registers: [metricsRegistry],
});

for (const [stage, operation] of RAG_STAGE_SERIES) {
  for (const outcome of RAG_STAGE_OUTCOMES) {
    ragStageDuration.zero({ stage, operation, outcome });
  }
}
ragGenerationSkippedTotal.inc(0);
for (const operation of RAG_GENERATION_OPERATIONS) {
  for (const outcome of [
    "ok",
    "retryable_error",
    "error",
    "timeout",
    "cancelled",
  ] as const satisfies readonly RagGenerationAttemptOutcome[]) {
    ragGenerationAttemptsTotal.inc({ operation, outcome }, 0);
  }
  for (const type of ["prompt", "output", "thoughts"] as const satisfies readonly RagTokenType[]) {
    ragTokensTotal.inc({ operation, type }, 0);
  }
}

// --- Document ingestion (P7.4, worker) -------------------------------------

/**
 * One per `document.ingest.requested` delivery. failed / exhausted are acked (the version is
 * marked failed in PostgreSQL), so they never reach the DLQ: alert on this counter.
 * `handler_threw` is recorded by the consumer (bug path), never returned by the handler.
 */
export const DOCUMENT_INGEST_OUTCOMES = [
  "indexed",
  "superseded",
  "duplicate",
  "document_missing",
  "invalid_message",
  "failed",
  "exhausted",
  "retry_scheduled",
  "lease_busy",
  "lease_lost",
  "infrastructure_retry",
  "requeued",
  "shutdown_released",
  "handler_threw",
] as const;
export type DocumentIngestDeliveryOutcome = (typeof DOCUMENT_INGEST_OUTCOMES)[number];

export const documentIngestDeliveriesTotal = new Counter({
  name: "document_ingest_deliveries_total",
  help: "document.ingest.requested deliveries handled by the ingestion consumer, by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry],
});

/**
 * Chunk + embed + Qdrant writes of one document version (one claimed attempt). Buckets to
 * 120 s = the handler deadline (a hypothesis until step 6 measures a real document).
 */
export const documentIngestDuration = new Histogram({
  name: "document_ingest_duration_seconds",
  help: "Indexing duration of one document version by outcome",
  labelNames: ["outcome"] as const,
  buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60, 120],
  registers: [metricsRegistry],
});

export const documentIngestChunksTotal = new Counter({
  name: "document_ingest_chunks_total",
  help: "Chunks written to Qdrant by completed document indexing runs",
  registers: [metricsRegistry],
});

for (const outcome of DOCUMENT_INGEST_OUTCOMES) documentIngestDeliveriesTotal.inc({ outcome }, 0);
for (const outcome of ["ok", "error"] as const) documentIngestDuration.zero({ outcome });
documentIngestChunksTotal.inc(0);

// Rate limiting of billable endpoints (P7.5). `limited_global` wins when both buckets are
// short: an exhausted global budget is the signal to alert on. `error` = limiter unavailable
// (Redis down/timeout) → the request got 503 (fail-closed).
export const RATE_LIMIT_OUTCOMES = [
  "allowed",
  "limited_client",
  "limited_global",
  "error",
] as const;
export type RateLimitOutcome = (typeof RATE_LIMIT_OUTCOMES)[number];

export const rateLimitDecisionsTotal = new Counter({
  name: "rate_limit_decisions_total",
  help: "Rate limiter decisions on billable endpoints by route and outcome",
  labelNames: ["route", "outcome"] as const,
  registers: [metricsRegistry],
});

for (const route of RATE_LIMITED_ROUTES) {
  for (const outcome of RATE_LIMIT_OUTCOMES) rateLimitDecisionsTotal.inc({ route, outcome }, 0);
}

// --- Agent (P8.4) -----------------------------------------------------------
// Labels are fixed enums from agent-labels.ts: a tool name the model invents is "unknown".
// Buckets: a warm model call takes 6–22 s with thinking, a cold one +14 s (P8.0, P8.3); the
// run deadline is 150 s.

export const agentRunsTotal = new Counter({
  name: "agent_runs_total",
  help: "Agent runs by stop reason (answered, or the limit / failure that stopped the run)",
  labelNames: ["stop_reason"] as const,
  registers: [metricsRegistry],
});

export const agentRunDuration = new Histogram({
  name: "agent_run_duration_seconds",
  help: "Agent run wall time by stop reason",
  labelNames: ["stop_reason"] as const,
  buckets: [1, 2.5, 5, 10, 20, 30, 45, 60, 90, 120, 150, 180],
  registers: [metricsRegistry],
});

export const agentRunSteps = new Histogram({
  name: "agent_run_steps",
  help: "Model calls (steps) per agent run, retries not counted",
  buckets: [1, 2, 3, 4, 5, 6, 8, 10],
  registers: [metricsRegistry],
});

/** One observation per model call attempt (a retry is a second attempt). */
export const agentModelCallDuration = new Histogram({
  name: "agent_model_call_duration_seconds",
  help: "Agent chat model call duration by outcome (ok, error kind, cancelled by the run)",
  labelNames: ["outcome"] as const,
  buckets: [0.5, 1, 2.5, 5, 10, 15, 20, 30, 45, 60],
  registers: [metricsRegistry],
});

export const agentToolCallsTotal = new Counter({
  name: "agent_tool_calls_total",
  help: "Agent tool calls by tool and outcome",
  labelNames: ["tool", "outcome"] as const,
  registers: [metricsRegistry],
});

/** As Ollama reports them (prompt_eval_count / eval_count); thinking is output. */
export const agentTokensTotal = new Counter({
  name: "agent_tokens_total",
  help: "Agent chat model tokens by type (input = prompt, output incl. thinking)",
  labelNames: ["type"] as const,
  registers: [metricsRegistry],
});

/** API only (P8.6): runs holding a slot of the AGENT_MAX_CONCURRENT gate. */
export const agentRunsInFlight = new Gauge({
  name: "agent_runs_in_flight",
  help: "Agent runs in flight in this API process",
  registers: [metricsRegistry],
});

/** API only (P8.6): requests refused with 503 AGENT_BUSY (gate full). */
export const agentBusyRejectionsTotal = new Counter({
  name: "agent_busy_rejections_total",
  help: "Agent requests refused because AGENT_MAX_CONCURRENT runs were already in flight",
  registers: [metricsRegistry],
});

agentBusyRejectionsTotal.inc(0);
for (const stopReason of AGENT_STOP_REASONS) {
  agentRunsTotal.inc({ stop_reason: stopReason }, 0);
  agentRunDuration.zero({ stop_reason: stopReason });
}
for (const outcome of AGENT_MODEL_CALL_OUTCOMES) agentModelCallDuration.zero({ outcome });
for (const tool of [...AGENT_TOOL_NAMES, "unknown"] as const) {
  for (const outcome of AGENT_TOOL_CALL_OUTCOMES) agentToolCallsTotal.inc({ tool, outcome }, 0);
}
for (const type of ["input", "output"] as const) agentTokensTotal.inc({ type }, 0);

/**
 * When the backlog gauges were last refreshed. The two gauges above keep their last
 * value if sampling fails; alert on `time() - this > N` to catch stale backlog data.
 */
export const outboxBacklogRefreshedAt = new Gauge({
  name: "outbox_backlog_last_refresh_timestamp_seconds",
  help: "Unix time of the last successful outbox backlog sample",
  registers: [metricsRegistry],
});

collectDefaultMetrics({
  register: metricsRegistry,
  prefix: "nodejs_",
});

const httpRequestsTotal = new Counter({
  name: "http_requests_total",
  help: "Total number of completed HTTP requests",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [metricsRegistry],
});

const httpRequestDuration = new Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

export function metricsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.path === "/v1/metrics") {
    next();
    return;
  }

  const startedAt = process.hrtime.bigint();

  res.once("finish", () => {
    const elapsedSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;

    // Використовуємо шаблон маршруту, а не URL із конкретними ID.
    // req.baseUrl — це частина URL клієнта як є, а Express матчить без урахування регістру:
    // `/V1/movies` дав би окремий route="/V1/movies", невидимий для SLO/alerts, що фільтрують
    // route="/v1/movies". Усі mount paths у нижньому регістрі й без параметрів, тож
    // нормалізація нічого не губить. route.path — це шаблон із коду, його не чіпаємо.
    const route = req.route
      ? `${req.baseUrl.toLowerCase()}${req.route.path}`
      : "unmatched";

    const labels = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
    };

    httpRequestsTotal.inc(labels);
    httpRequestDuration.observe(labels, elapsedSeconds);
  });

  next();
}
