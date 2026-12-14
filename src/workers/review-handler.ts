import type { Logger } from "pino";
import { withSpan } from "../infrastructure/spans.ts";
import {
  reviewDeliveriesTotal,
  reviewGenerationDuration,
  type ReviewDeliveryOutcome,
} from "../infrastructure/metrics.ts";
import type { QueueDelivery } from "../messaging/queue-consumer.ts";
import { retryTierFor, type ReviewRetryTier } from "../messaging/topology.ts";
import { RagInputError, RagUpstreamError } from "../modules/rag/rag.errors.ts";
import type { MovieReviewResult } from "../modules/rag/generation/movie-review-generation.service.ts";
import type { ReviewGeneratorConfig } from "../config/review-generator.ts";
import type { ReviewGenerator } from "../modules/reviews/review-generator.ts";
import type {
  ClaimResult,
  ReviewJobProcessing,
} from "../modules/reviews/review-job-processing.repository.ts";
import { parseReviewRequestedMessage } from "../modules/reviews/review-messages.ts";
import type { ReviewStreamPublisher } from "../modules/reviews/review-stream.ts";

// Review consumer logic (P5.4): one `review.requested` delivery → job state + ack decision.
//
// Rules:
// - The job row decides (status, lease, attempts, movie version); the message only names it.
// - DB first, then broker: a crash between the two leaves the message unacked → redelivered →
//   the next delivery sees the DB state. Cost: an extra attempt (possibly a billable
//   duplicate), never a lost job.
// - Generation runs outside any transaction; the lease (DB) marks the job as taken.
// - A retry is a NEW copy in a TTL retry queue (published with confirm) and only then the
//   original is acked. `nack(requeue=true)` is only the fallback when that publish fails, and
//   only after a pause: an explicit requeue does NOT count towards the quorum delivery-limit
//   (observed 2026-11-25 on RabbitMQ 4.x: 13 requeues, no x-delivery-count, never
//   dead-lettered), so without the pause a persistent publish failure is a hot redelivery
//   loop. The count is bounded by DB attempts on the main path; the pause bounds the rate.

/**
 * Unacked deliveries per consumer = concurrent generations; per generator kind.
 * - ollama: 1. One local GPU, shared with the agent and query embeddings; Ollama serves its
 *   queue FIFO without priorities, so every extra review in flight is latency added to the
 *   interactive requests. RabbitMQ is the queue instead (2026-12-13).
 * - gemini / fake: 4 (bounds billable parallelism).
 * LAB: simplified — per process: two worker processes (host + kind) double it.
 */
export const REVIEW_PREFETCH: Readonly<Record<ReviewGeneratorConfig["kind"], number>> = Object.freeze({
  ollama: 1,
  gemini: 4,
  fake: 4,
});

export const REVIEW_CONSUMER_SETTINGS = Object.freeze({
  maxAttempts: 5,
  /** Whole generation incl. the generator's own in-process retries. */
  generationDeadlineMs: 90_000,
  /** > deadline + time to write the result; otherwise a slow success loses its lease. */
  leaseSeconds: 120,
  /** Delay before looking again at a job another consumer holds. */
  leaseBusyTier: retryTierFor(2),
  /** Delay after an infrastructure error (PostgreSQL) — no attempt is counted. */
  infrastructureTier: retryTierFor(1),
  /**
   * Pause before the nack(requeue=true) fallback (holds one prefetch slot meanwhile).
   * LAB: simplified — rate-limits, doesn't bound: with PostgreSQL AND the retry publish
   * failing, the message cycles every few seconds until one of them recovers.
   */
  requeueDelayMs: 5_000,
  /**
   * Graceful shutdown (P5.6): wait this long for in-flight deliveries after cancelling the
   * consumer, then abort the generations still running (fits a 30 s termination grace).
   */
  drainTimeoutMs: 25_000,
  /** After the abort: time for the aborted handlers to release their jobs and settle. */
  drainAbortGraceMs: 5_000,
});

/** One broker delivery, bound to the channel it arrived on (QueueConsumer). */
export type ReviewDelivery = QueueDelivery;

export interface ReviewHandlerDeps {
  jobs: ReviewJobProcessing;
  generator: ReviewGenerator;
  workerId: string;
  logger: Logger;
  settings?: typeof REVIEW_CONSUMER_SETTINGS;
  /**
   * Aborted by the worker when the shutdown drain times out (P5.6). A generation that fails
   * after it fired is released with its attempt refunded and requeued, not retried.
   */
  shutdownSignal?: AbortSignal;
  /**
   * Live text of each attempt to a Redis Stream (review-stream.ts). Optional: without it the
   * generation runs exactly as before. Best-effort, never changes the delivery outcome.
   */
  stream?: ReviewStreamPublisher;
}

/**
 * duplicate = job already terminal; job_missing = movie (and job) deleted; failed = permanent
 * generation error; exhausted = attempts used up; requeued = retry publish failed →
 * nack(requeue=true). The list lives in metrics.ts (`review_deliveries_total` labels);
 * `handler_threw` is recorded by the consumer, never returned.
 */
export type ReviewOutcome = Exclude<ReviewDeliveryOutcome, "handler_threw">;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Permanent: retrying can't help (bad input, non-retryable upstream answer). */
function isPermanent(error: unknown): boolean {
  if (error instanceof RagInputError) return true;
  if (error instanceof RagUpstreamError) return !error.retryable;
  // Unknown errors (deadline abort, network, bugs) count as transient: attempts bound them.
  return false;
}

/** Handles one delivery and counts its outcome (a throw is counted by the consumer). */
export async function handleReviewDelivery(
  delivery: ReviewDelivery,
  deps: ReviewHandlerDeps,
): Promise<ReviewOutcome> {
  // Own span, not the amqplib `<queue> process` span: that one ends inside ack/nack, i.e.
  // before the outcome is known, and attributes set after end() are dropped.
  return withSpan("review delivery", {}, async (span) => {
    const outcome = await processReviewDelivery(delivery, deps);
    reviewDeliveriesTotal.inc({ outcome });
    span.setAttribute("review.outcome", outcome);
    return outcome;
  });
}

async function processReviewDelivery(
  delivery: ReviewDelivery,
  deps: ReviewHandlerDeps,
): Promise<ReviewOutcome> {
  const settings = deps.settings ?? REVIEW_CONSUMER_SETTINGS;
  const parsed = parseReviewRequestedMessage(delivery.content);

  if (!parsed.ok) {
    deps.logger.error(
      { messageId: delivery.messageId, error: parsed.error, result: "invalid_message" },
      "Review message rejected to the DLQ",
    );
    delivery.deadLetter();
    return "invalid_message";
  }

  const { jobId } = parsed.message;
  const log = deps.logger.child({ jobId, messageId: delivery.messageId });

  /** Retry copy → ack, or requeue when the copy can't be published. */
  const retryLater = async (
    tier: ReviewRetryTier,
    failedAttempt: number,
    outcome: ReviewOutcome,
    context: Record<string, unknown>,
  ): Promise<ReviewOutcome> => {
    // The retry copy's `publish` span (amqplib) is a child of this one, so the next delivery
    // continues the same trace.
    const published = await withSpan(
      "review retry",
      {
        attributes: {
          "review.retry.queue": tier.queue,
          "review.retry.failed_attempt": failedAttempt,
          "review.retry.reason": outcome,
        },
      },
      async (span) => {
        const ok = await delivery.publishRetry(tier, failedAttempt);
        span.setAttribute("review.retry.published", ok);
        return ok;
      },
    );
    if (published) {
      delivery.ack();
      log.warn({ ...context, result: outcome, retryQueue: tier.queue }, "Review retry scheduled");
      return outcome;
    }
    await new Promise((resolve) => setTimeout(resolve, settings.requeueDelayMs));
    delivery.requeue();
    log.warn(
      { ...context, result: "requeued", delayMs: settings.requeueDelayMs },
      "Review retry publish failed; message requeued after a pause",
    );
    return "requeued";
  };

  let claim: ClaimResult;
  try {
    claim = await withSpan("review claim", { attributes: { "review.job_id": jobId } }, async (span) => {
      const result = await deps.jobs.claim(jobId, {
        workerId: deps.workerId,
        leaseSeconds: settings.leaseSeconds,
        maxAttempts: settings.maxAttempts,
      });
      span.setAttribute("review.claim.result", result.kind);
      if ("attempts" in result) span.setAttribute("review.attempt", result.attempts);
      return result;
    });
  } catch (error) {
    // PostgreSQL unavailable: nothing was written, so no attempt is counted.
    return retryLater(settings.infrastructureTier, 0, "infrastructure_retry", {
      err: error,
    });
  }

  switch (claim.kind) {
    case "missing":
      delivery.ack();
      log.info({ result: "job_missing" }, "Review job no longer exists; message acked");
      return "job_missing";

    case "terminal":
      delivery.ack();
      log.info({ status: claim.status, result: "duplicate" }, "Review job already finished");
      return "duplicate";

    case "lease_busy":
      return retryLater(settings.leaseBusyTier, claim.attempts, "lease_busy", {
        attempts: claim.attempts,
      });

    case "superseded":
      delivery.ack();
      log.info(
        { jobVersion: claim.jobVersion, currentVersion: claim.currentVersion, result: "superseded" },
        "Review job superseded by a newer movie version",
      );
      return "superseded";

    case "exhausted":
      delivery.deadLetter();
      log.error({ attempts: claim.attempts, result: "exhausted" }, "Review job failed: attempts exhausted");
      return "exhausted";

    case "claimed":
      break;
  }

  // Destructured: narrowing of `claim` doesn't reach into the nested functions below.
  const { attempts, leaseToken, movie } = claim;
  const stream = deps.stream?.open(jobId, attempts);

  try {
    return await generateAndSettle();
  } finally {
    // After the job row was updated (or the update failed): `end` tells readers to look at
    // PostgreSQL. Bounded by the Redis command timeout per append; never throws.
    await stream?.end();
  }

  async function generateAndSettle(): Promise<ReviewOutcome> {
    try {
      let result: MovieReviewResult;
      const endGeneration = reviewGenerationDuration.startTimer();
      try {
        const deadline = AbortSignal.timeout(settings.generationDeadlineMs);
        // Attributes: attempt and model only — never the movie text or the generated review.
        result = await withSpan(
          "review generate",
          { attributes: { "review.attempt": attempts } },
          async (span) => {
            const generated = await deps.generator.generate({
              ...movie,
              signal:
                deps.shutdownSignal === undefined
                  ? deadline
                  : AbortSignal.any([deadline, deps.shutdownSignal]),
              ...(stream ? { onDelta: stream.onDelta } : {}),
            });
            span.setAttribute("review.model", generated.model);
            return generated;
          },
        );
        endGeneration({ outcome: "ok" });
      } catch (error) {
        endGeneration({ outcome: "error" });
        // Any failure after the shutdown abort counts as the abort: the generator may surface
        // it as its own error type. LAB: simplified — a real failure racing the abort is
        // refunded too.
        if (deps.shutdownSignal?.aborted === true) return await releaseForShutdown(error);
        return await handleGenerationError(error);
      }

      if (await deps.jobs.complete(jobId, leaseToken, result)) {
        delivery.ack();
        log.info({ attempts, model: result.model, result: "succeeded" }, "Review generated");
        return "succeeded";
      }

      // Our lease expired and another consumer took the job over: its outcome counts.
      delivery.ack();
      log.warn({ attempts, result: "lease_lost" }, "Review result discarded: lease lost");
      return "lease_lost";
    } catch (error) {
      // Writing the outcome failed (PostgreSQL). The job stays `running` with our lease; the
      // retry copy finds it lease_busy until the lease expires, then takes it over (one more
      // attempt, a billable duplicate if generation had succeeded).
      return retryLater(settings.infrastructureTier, 0, "infrastructure_retry", {
        attempts,
        err: error,
      });
    }
  }

  /**
   * Shutdown abort: job back to `queued` without spending the attempt, message requeued
   * (no delay needed; an explicit requeue isn't counted by the delivery-limit). If the
   * channel is already closed, the requeue is a no-op and the broker redelivers anyway.
   */
  async function releaseForShutdown(error: unknown): Promise<ReviewOutcome> {
    if (!(await deps.jobs.releaseForShutdown(jobId, leaseToken))) {
      delivery.ack();
      log.warn({ attempts, result: "lease_lost" }, "Shutdown release not recorded: lease lost");
      return "lease_lost";
    }
    delivery.requeue();
    log.warn(
      { attempts, err: error, result: "shutdown_released" },
      "Review generation aborted by shutdown; job released, message requeued",
    );
    return "shutdown_released";
  }

  async function handleGenerationError(error: unknown): Promise<ReviewOutcome> {
    const message = errorMessage(error);

    if (isPermanent(error) || attempts >= settings.maxAttempts) {
      const outcome: ReviewOutcome = isPermanent(error) ? "failed" : "exhausted";
      if (!(await deps.jobs.fail(jobId, leaseToken, message))) {
        delivery.ack();
        log.warn({ attempts, result: "lease_lost" }, "Review failure not recorded: lease lost");
        return "lease_lost";
      }
      delivery.deadLetter();
      log.error({ attempts, err: error, result: outcome }, "Review job failed");
      return outcome;
    }

    if (!(await deps.jobs.release(jobId, leaseToken, message))) {
      delivery.ack();
      log.warn({ attempts, result: "lease_lost" }, "Review retry not recorded: lease lost");
      return "lease_lost";
    }

    return retryLater(retryTierFor(attempts), attempts, "retry_scheduled", {
      attempts,
      err: error,
    });
  }
}
