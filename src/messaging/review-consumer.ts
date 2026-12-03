import type { Logger } from "pino";
import { reviewDeliveriesTotal } from "../infrastructure/metrics.ts";
import { REVIEW_CONSUMER_SETTINGS, type ReviewDelivery } from "../workers/review-handler.ts";
import { QueueConsumer } from "./queue-consumer.ts";
import { assertReviewConsumerTopology, REVIEWS_QUEUE } from "./topology.ts";

// Review consumer (P5.4): `reviews.generate` with manual ack; each delivery goes to the
// handler (src/workers/review-handler.ts). Channel lifecycle, single settle, retry publish and
// drain live in QueueConsumer (queue-consumer.ts, shared with document ingestion since P7.4).

export type { DrainOptions, DrainResult } from "./queue-consumer.ts";

export type ReviewDeliveryHandler = (delivery: ReviewDelivery) => Promise<unknown>;

export interface ReviewConsumerOptions {
  prefetch: number;
  /** Test seams. */
  reopenDelayMs?: number;
  retryPublishTimeoutMs?: number;
  /** Pause before the handler-threw requeue (default: the handler's `requeueDelayMs`). */
  requeueDelayMs?: number;
}

export class ReviewConsumer extends QueueConsumer {
  constructor(handler: ReviewDeliveryHandler, logger: Logger, options: ReviewConsumerOptions) {
    super(handler, logger, {
      name: "Review consumer",
      queue: REVIEWS_QUEUE,
      assertTopology: assertReviewConsumerTopology,
      failedAttemptHeader: "x-review-failed-attempt",
      prefetch: options.prefetch,
      requeueDelayMs: options.requeueDelayMs ?? REVIEW_CONSUMER_SETTINGS.requeueDelayMs,
      onHandlerThrew: () => reviewDeliveriesTotal.inc({ outcome: "handler_threw" }),
      ...(options.reopenDelayMs !== undefined ? { reopenDelayMs: options.reopenDelayMs } : {}),
      ...(options.retryPublishTimeoutMs !== undefined
        ? { retryPublishTimeoutMs: options.retryPublishTimeoutMs }
        : {}),
    });
  }
}
