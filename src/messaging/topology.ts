import type { Channel } from "amqplib";
import { DOCUMENT_INGEST_REQUESTED_ROUTING_KEY } from "../modules/documents/document-messages.ts";
import { VIDEO_UPLOADED_ROUTING_KEY } from "../modules/media/media-messages.ts";
import { REVIEW_REQUESTED_ROUTING_KEY } from "../modules/reviews/review-messages.ts";

// Broker topology owned by this service (P5, documents P7.4). Every work queue has the same
// shape (assertWorkQueueTopology):
//
//   movies.events (topic) ──<routing key>──▶ <queue> (quorum)
//                                              │ nack(requeue=false) / delivery-limit
//                                              ▼
//                                movies.dlx (direct) ──▶ <queue>.dlq (quorum)
//
//   consumer ──default exchange──▶ <queue>.retry.<delay> (quorum, x-message-ttl)
//                                     │ TTL expired → dead-lettered
//                                     └──▶ default exchange, routing key <queue>
//
// Work queues: reviews.generate ← review.requested (P5.4),
//              documents.ingest ← document.ingest.requested (P7.4),
//              media.transcode ← video.uploaded (V2: declared, consumer in V3).
//
// Declarations are idempotent; re-declaring a queue with DIFFERENT arguments fails with
// PRECONDITION_FAILED (406) and, inside the recovery `setup`, turns into an endless reconnect
// loop (src/infrastructure/rabbitmq.ts). Changing an argument below therefore needs the queue
// deleted first (or a new queue name) — there is no in-place migration for queue arguments.
// topology.test.ts pins the exact arguments of every queue.

/** Topic exchange for all domain events of the service; routing keys like `review.requested`. */
export const EVENTS_EXCHANGE = "movies.events";

/** Dead-letter exchange: messages the consumer gave up on. Routing key = source queue. */
export const DEAD_LETTER_EXCHANGE = "movies.dlx";

/** One retry queue: messages wait `delayMs`, then go back to the work queue. */
export interface RetryTier {
  readonly queue: string;
  readonly delayMs: number;
}

export interface WorkQueueSpec {
  readonly queue: string;
  readonly deadLetterQueue: string;
  /** Routing key on EVENTS_EXCHANGE bound to the queue. */
  readonly routingKey: string;
  /** Broker-side poison-message limit (see REVIEWS_DELIVERY_LIMIT). */
  readonly deliveryLimit: number;
  /** Index = failed attempt number - 1 (the last tier repeats). */
  readonly retryTiers: readonly RetryTier[];
}

export const REVIEWS_QUEUE = "reviews.generate";
export const REVIEWS_DEAD_LETTER_QUEUE = "reviews.generate.dlq";

/**
 * Poison-message safety net: a message delivered this many times without an ack (e.g. the
 * consumer crashes before acking) is dead-lettered by the broker. DB `attempts` can't cover
 * that case — a crashing process never writes them.
 *
 * LAB: simplified — a message dead-lettered this way leaves its job `queued`/`running`
 * forever (nothing consumes the DLQ), and the partial unique index blocks a new job for the
 * same movie version. Detected by the DLQ > 0 alert (P5.5), fixed manually (SQL in
 * docs/progress/messaging.md → P5.4 → Failure modes). Production would also run a
 * reconciliation that re-enqueues stale non-terminal jobs (proposed as P5.4b).
 */
export const REVIEWS_DELIVERY_LIMIT = 10;

/**
 * Retry delays, one queue per delay: RabbitMQ expires messages only at the HEAD of a queue,
 * so one queue with per-message TTLs would let a 5 min message block a 10 s one behind it.
 * Index = failed attempt number - 1 (the last tier repeats).
 */
export const REVIEW_RETRY_TIERS = Object.freeze([
  { queue: "reviews.generate.retry.10s", delayMs: 10_000 },
  { queue: "reviews.generate.retry.30s", delayMs: 30_000 },
  { queue: "reviews.generate.retry.2m", delayMs: 120_000 },
  { queue: "reviews.generate.retry.5m", delayMs: 300_000 },
] as const);

export type ReviewRetryTier = (typeof REVIEW_RETRY_TIERS)[number];

export const REVIEWS_WORK_QUEUE: WorkQueueSpec = Object.freeze({
  queue: REVIEWS_QUEUE,
  deadLetterQueue: REVIEWS_DEAD_LETTER_QUEUE,
  routingKey: REVIEW_REQUESTED_ROUTING_KEY,
  deliveryLimit: REVIEWS_DELIVERY_LIMIT,
  retryTiers: REVIEW_RETRY_TIERS,
});

export const DOCUMENTS_INGEST_QUEUE = "documents.ingest";
export const DOCUMENTS_INGEST_DEAD_LETTER_QUEUE = "documents.ingest.dlq";

/**
 * Same safety net as reviews. A document dead-lettered by the broker stays pending
 * (version > indexed_version) with nothing queued for it: re-run the producer with
 * `--force` (LAB: no reconciliation sweep, cf. the migration header).
 */
export const DOCUMENTS_INGEST_DELIVERY_LIMIT = 10;

/** Ingestion is not user-facing: fewer, longer tiers than reviews (Ollama restarts, Qdrant down). */
export const DOCUMENT_RETRY_TIERS = Object.freeze([
  { queue: "documents.ingest.retry.10s", delayMs: 10_000 },
  { queue: "documents.ingest.retry.1m", delayMs: 60_000 },
  { queue: "documents.ingest.retry.5m", delayMs: 300_000 },
] as const);

export const DOCUMENTS_INGEST_WORK_QUEUE: WorkQueueSpec = Object.freeze({
  queue: DOCUMENTS_INGEST_QUEUE,
  deadLetterQueue: DOCUMENTS_INGEST_DEAD_LETTER_QUEUE,
  routingKey: DOCUMENT_INGEST_REQUESTED_ROUTING_KEY,
  deliveryLimit: DOCUMENTS_INGEST_DELIVERY_LIMIT,
  retryTiers: DOCUMENT_RETRY_TIERS,
});

export const MEDIA_TRANSCODE_QUEUE = "media.transcode";
export const MEDIA_TRANSCODE_DEAD_LETTER_QUEUE = "media.transcode.dlq";

/** Same safety net as reviews/documents. */
export const MEDIA_TRANSCODE_DELIVERY_LIMIT = 10;

/** Transcoding (V3) is long and not user-blocking: few, long tiers. Declared in V2 already. */
export const MEDIA_TRANSCODE_RETRY_TIERS = Object.freeze([
  { queue: "media.transcode.retry.30s", delayMs: 30_000 },
  { queue: "media.transcode.retry.2m", delayMs: 120_000 },
  { queue: "media.transcode.retry.10m", delayMs: 600_000 },
] as const);

export const MEDIA_TRANSCODE_WORK_QUEUE: WorkQueueSpec = Object.freeze({
  queue: MEDIA_TRANSCODE_QUEUE,
  deadLetterQueue: MEDIA_TRANSCODE_DEAD_LETTER_QUEUE,
  routingKey: VIDEO_UPLOADED_ROUTING_KEY,
  deliveryLimit: MEDIA_TRANSCODE_DELIVERY_LIMIT,
  retryTiers: MEDIA_TRANSCODE_RETRY_TIERS,
});

// Quorum queues dead-letter at-most-once by default: a message being moved to the DLX can be
// lost if the broker fails mid-way. at-least-once needs `x-overflow: reject-publish`
// (otherwise the broker silently falls back to at-most-once). With no max-length set, the
// overflow setting itself never triggers.
const AT_LEAST_ONCE_DEAD_LETTERING = Object.freeze({
  "x-dead-letter-strategy": "at-least-once",
  "x-overflow": "reject-publish",
});

export type TopologyChannel = Pick<Channel, "assertExchange" | "assertQueue" | "bindQueue">;

/** Publisher side (outbox relay): only the exchange. */
export async function assertPublisherTopology(
  channel: Pick<Channel, "assertExchange">,
): Promise<void> {
  await channel.assertExchange(EVENTS_EXCHANGE, "topic", { durable: true });
}

/** Consumer side of one work queue: queue, binding, retry queues, DLX and DLQ. */
export async function assertWorkQueueTopology(
  channel: TopologyChannel,
  spec: WorkQueueSpec,
): Promise<void> {
  await assertPublisherTopology(channel);
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, "direct", { durable: true });

  await channel.assertQueue(spec.deadLetterQueue, {
    durable: true,
    arguments: { "x-queue-type": "quorum" },
  });
  await channel.bindQueue(spec.deadLetterQueue, DEAD_LETTER_EXCHANGE, spec.queue);

  await channel.assertQueue(spec.queue, {
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-delivery-limit": spec.deliveryLimit,
      "x-dead-letter-exchange": DEAD_LETTER_EXCHANGE,
      "x-dead-letter-routing-key": spec.queue,
      ...AT_LEAST_ONCE_DEAD_LETTERING,
    },
  });
  await channel.bindQueue(spec.queue, EVENTS_EXCHANGE, spec.routingKey);

  for (const tier of spec.retryTiers) {
    // No consumer: messages sit until the TTL, then go back to the work queue through the
    // default exchange ("" routes by queue name).
    await channel.assertQueue(tier.queue, {
      durable: true,
      arguments: {
        "x-queue-type": "quorum",
        "x-message-ttl": tier.delayMs,
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": spec.queue,
        ...AT_LEAST_ONCE_DEAD_LETTERING,
      },
    });
  }
}

/** Consumer side (review worker). */
export async function assertReviewConsumerTopology(channel: TopologyChannel): Promise<void> {
  await assertWorkQueueTopology(channel, REVIEWS_WORK_QUEUE);
}

/** Consumer side (document ingestion, P7.4). */
export async function assertDocumentIngestTopology(channel: TopologyChannel): Promise<void> {
  await assertWorkQueueTopology(channel, DOCUMENTS_INGEST_WORK_QUEUE);
}

/**
 * media.transcode (V2): declared without a consumer so `video.uploaded` is queued, not returned
 * to the relay as unroutable (mandatory publish). The consumer arrives in V3.
 */
export async function assertMediaTranscodeTopology(channel: TopologyChannel): Promise<void> {
  await assertWorkQueueTopology(channel, MEDIA_TRANSCODE_WORK_QUEUE);
}

/** Tier for the given failed attempt (1-based) of a tier list; the last tier repeats. */
export function retryTierIn<T extends RetryTier>(tiers: readonly T[], failedAttempt: number): T {
  if (tiers.length === 0) throw new Error("retry tier list is empty");
  const index = Math.min(Math.max(failedAttempt, 1), tiers.length) - 1;
  // Index is clamped to the array bounds above.
  return tiers[index] as T;
}

/** Review retry queue for the given failed attempt (1-based); the last tier repeats. */
export function retryTierFor(failedAttempt: number): ReviewRetryTier {
  return retryTierIn(REVIEW_RETRY_TIERS, failedAttempt);
}
