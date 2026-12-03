import type { Logger } from "pino";
import {
  documentIngestChunksTotal,
  documentIngestDeliveriesTotal,
  documentIngestDuration,
  type DocumentIngestDeliveryOutcome,
} from "../infrastructure/metrics.ts";
import { withSpan } from "../infrastructure/spans.ts";
import type { Span } from "@opentelemetry/api";
import type { QueueDelivery } from "../messaging/queue-consumer.ts";
import { DOCUMENT_RETRY_TIERS, retryTierIn, type RetryTier } from "../messaging/topology.ts";
import type {
  DocumentClaimResult,
  DocumentIngestion,
} from "../modules/documents/document-ingestion.repository.ts";
import { parseDocumentIngestRequestedMessage } from "../modules/documents/document-messages.ts";
import { chunkMarkdown, DEFAULT_CHUNKING } from "../modules/rag/chunking/chunker.ts";
import { RagInputError, RagUpstreamError } from "../modules/rag/rag.errors.ts";
import type {
  QdrantDocumentService,
  ReplaceDocumentChunksResult,
} from "../modules/rag/vector-store/qdrant-document.service.ts";

// Document ingestion consumer logic (P7.4): one `document.ingest.requested` delivery →
// document state + ack decision. Same rules as the review handler (review-handler.ts):
// - The `documents` row decides (version, indexed_version, failed_version, lease, attempts);
//   the message only names (documentId, version).
// - DB first, then broker: a crash between the two leaves the message unacked → redelivered →
//   the next delivery sees the DB state (cost: one more attempt, never a lost document).
// - Chunk → embed → Qdrant runs outside any transaction; the lease marks the row as taken.
// - A retry is a NEW copy in a TTL retry queue (confirmed), then the original is acked;
//   nack(requeue=true) only as the paused fallback when that publish fails.
// Unlike reviews, a given-up version is acked, not dead-lettered: `failed_version` records it
// and the DLQ stays for messages nobody can process (invalid body / version, broker limit).
//
// Idempotent: Qdrant point IDs are deterministic (documentId:chunkIndex) and the stale delete
// is a filter, so repeating a version's work rewrites the same points.
//
// LAB: simplified — fencing is by lease only. A worker whose lease expired mid-indexing (it
// ran past `leaseSeconds`) can still finish a Qdrant write after another worker indexed the
// same or a newer version; its DB complete is then refused (lease lost), but Qdrant may hold
// its chunks until the next version. The deadline (< lease) and the abort check before every
// Qdrant write make this unlikely, not impossible (the Qdrant client can't cancel a request
// in flight). Production would fence writes with the version (conditional upsert / payload
// check) or index into a fresh version and switch an alias.

export const DOCUMENT_INGEST_SETTINGS = Object.freeze({
  /** Unacked deliveries per consumer = documents indexed at once (bounds Ollama load). */
  prefetch: 2,
  maxAttempts: 5,
  /**
   * Whole chunk + embed + Qdrant run of one document. Hypothesis, not measured: 1 MB ≈ 1500
   * chunks; Ollama embeds a batch of 32 in parallel per Qdrant write (step 6 measures it).
   */
  deadlineMs: 120_000,
  /** > deadline + time to write the result; otherwise a slow success loses its lease. */
  leaseSeconds: 180,
  /** Delay before looking again at a document another consumer holds. */
  leaseBusyTier: retryTierIn(DOCUMENT_RETRY_TIERS, 2),
  /** Delay after an infrastructure error (PostgreSQL) — no attempt is counted. */
  infrastructureTier: retryTierIn(DOCUMENT_RETRY_TIERS, 1),
  /** Pause before the nack(requeue=true) fallback (as reviews). */
  requeueDelayMs: 5_000,
  /** Graceful shutdown: same budget as the review consumer (drained in parallel). */
  drainTimeoutMs: 25_000,
  drainAbortGraceMs: 5_000,
});

/**
 * indexed = chunks written, row updated; duplicate = version already indexed or given up on;
 * document_missing = row gone; invalid_message = unparsable body or a version the row never
 * had (DLQ); failed = permanent error; exhausted = attempts used up; requeued = retry publish
 * failed → nack(requeue=true). The list lives in metrics.ts (`document_ingest_deliveries_total`
 * labels); `handler_threw` is recorded by the consumer, never returned.
 */
export type DocumentIngestOutcome = Exclude<DocumentIngestDeliveryOutcome, "handler_threw">;

export type DocumentIndexer = Pick<QdrantDocumentService, "replaceDocumentChunks">;

export interface DocumentIngestHandlerDeps {
  documents: DocumentIngestion;
  indexer: DocumentIndexer;
  workerId: string;
  logger: Logger;
  settings?: typeof DOCUMENT_INGEST_SETTINGS;
  /** Aborted by the worker when the shutdown drain times out: work released, attempt refunded. */
  shutdownSignal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Permanent: retrying can't help (bad content/chunks, non-retryable embed/Qdrant answer). */
function isPermanent(error: unknown): boolean {
  if (error instanceof RagInputError) return true;
  if (error instanceof RagUpstreamError) return !error.retryable;
  // Unknown errors (deadline abort, network, bugs) count as transient: attempts bound them.
  return false;
}

/** Handles one delivery and counts its outcome (a throw is counted by the consumer). */
export async function handleDocumentIngestDelivery(
  delivery: QueueDelivery,
  deps: DocumentIngestHandlerDeps,
): Promise<DocumentIngestOutcome> {
  // Own span, not the amqplib `<queue> process` span: that one ends inside ack/nack, before
  // the outcome is known (as reviews). Attributes: ids, version, counts — never the text.
  return withSpan("document ingest delivery", {}, async (span) => {
    const outcome = await processDocumentIngestDelivery(delivery, deps, span);
    documentIngestDeliveriesTotal.inc({ outcome });
    span.setAttribute("document.ingest.outcome", outcome);
    return outcome;
  });
}

async function processDocumentIngestDelivery(
  delivery: QueueDelivery,
  deps: DocumentIngestHandlerDeps,
  span: Span,
): Promise<DocumentIngestOutcome> {
  const settings = deps.settings ?? DOCUMENT_INGEST_SETTINGS;
  const parsed = parseDocumentIngestRequestedMessage(delivery.content);

  if (!parsed.ok) {
    deps.logger.error(
      { messageId: delivery.messageId, error: parsed.error, result: "invalid_message" },
      "Document ingest message rejected to the DLQ",
    );
    delivery.deadLetter();
    return "invalid_message";
  }

  const { documentId, version } = parsed.message;
  span.setAttributes({ "document.id": documentId, "document.version": version });
  const log = deps.logger.child({ documentId, version, messageId: delivery.messageId });

  /** Retry copy → ack, or requeue when the copy can't be published. */
  const retryLater = async (
    tier: RetryTier,
    failedAttempt: number,
    outcome: DocumentIngestOutcome,
    context: Record<string, unknown>,
  ): Promise<DocumentIngestOutcome> => {
    // The retry copy's `publish` span (amqplib) is a child of this one: the next delivery
    // continues the same trace.
    const published = await withSpan(
      "document ingest retry",
      {
        attributes: {
          "document.ingest.retry.queue": tier.queue,
          "document.ingest.retry.failed_attempt": failedAttempt,
          "document.ingest.retry.reason": outcome,
        },
      },
      async (retrySpan) => {
        const ok = await delivery.publishRetry(tier, failedAttempt);
        retrySpan.setAttribute("document.ingest.retry.published", ok);
        return ok;
      },
    );
    if (published) {
      delivery.ack();
      log.warn({ ...context, result: outcome, retryQueue: tier.queue }, "Document ingest retry scheduled");
      return outcome;
    }
    await new Promise((resolve) => setTimeout(resolve, settings.requeueDelayMs));
    delivery.requeue();
    log.warn(
      { ...context, result: "requeued", delayMs: settings.requeueDelayMs },
      "Document ingest retry publish failed; message requeued after a pause",
    );
    return "requeued";
  };

  let claim: DocumentClaimResult;
  try {
    claim = await withSpan("document ingest claim", {}, async (claimSpan) => {
      const result = await deps.documents.claim(documentId, version, {
        workerId: deps.workerId,
        leaseSeconds: settings.leaseSeconds,
        maxAttempts: settings.maxAttempts,
      });
      claimSpan.setAttribute("document.ingest.claim.result", result.kind);
      if ("attempts" in result) claimSpan.setAttribute("document.ingest.attempt", result.attempts);
      return result;
    });
  } catch (error) {
    // PostgreSQL unavailable: nothing was written, so no attempt is counted.
    return retryLater(settings.infrastructureTier, 0, "infrastructure_retry", { err: error });
  }

  switch (claim.kind) {
    case "missing":
      delivery.ack();
      log.info({ result: "document_missing" }, "Document no longer exists; message acked");
      return "document_missing";

    case "invalid_version":
      delivery.deadLetter();
      log.error(
        { currentVersion: claim.currentVersion, result: "invalid_message" },
        "Document ingest message names a version newer than the row; rejected to the DLQ",
      );
      return "invalid_message";

    case "superseded":
      delivery.ack();
      log.info(
        { currentVersion: claim.currentVersion, result: "superseded" },
        "Document version superseded by a newer one",
      );
      return "superseded";

    case "duplicate":
      delivery.ack();
      log.info({ reason: claim.reason, result: "duplicate" }, "Document version already handled");
      return "duplicate";

    case "lease_busy":
      return retryLater(settings.leaseBusyTier, claim.attempts, "lease_busy", {
        attempts: claim.attempts,
      });

    case "exhausted":
      delivery.ack();
      log.error({ attempts: claim.attempts, result: "exhausted" }, "Document ingest failed: attempts exhausted");
      return "exhausted";

    case "claimed":
      break;
  }

  const { attempts, leaseToken } = claim;

  try {
    let result: ReplaceDocumentChunksResult;
    const endIndexing = documentIngestDuration.startTimer();
    try {
      const deadline = AbortSignal.timeout(settings.deadlineMs);
      const signal =
        deps.shutdownSignal === undefined ? deadline : AbortSignal.any([deadline, deps.shutdownSignal]);
      // Children: `rag embed` per chunk and `rag index` per Qdrant write (operation ingest).
      result = await withSpan(
        "document ingest index",
        { attributes: { "document.ingest.attempt": attempts } },
        async (indexSpan) => {
          // Pure and synchronous; a chunker error (bad options) is a bug → transient path.
          const chunks = chunkMarkdown(claim.content, DEFAULT_CHUNKING).map(
            ({ chunkIndex, content }) => ({ chunkIndex, content }),
          );
          indexSpan.setAttribute("document.ingest.chunks", chunks.length);
          const indexed = await deps.indexer.replaceDocumentChunks(
            { documentId, documentVersion: version, source: claim.source, chunks },
            signal,
          );
          indexSpan.setAttribute("document.ingest.collection", indexed.collection);
          return indexed;
        },
      );
      endIndexing({ outcome: "ok" });
    } catch (error) {
      endIndexing({ outcome: "error" });
      // Any failure after the shutdown abort counts as the abort (as reviews, P5.6).
      if (deps.shutdownSignal?.aborted === true) return await releaseForShutdown(error);
      return await handleIndexError(error);
    }

    const recorded = await deps.documents.complete(documentId, leaseToken, {
      version,
      chunkCount: result.chunkCount,
      collection: result.collection,
    });
    delivery.ack();
    if (recorded) {
      documentIngestChunksTotal.inc(result.chunkCount);
      log.info(
        { attempts, chunks: result.chunkCount, collection: result.collection, result: "indexed" },
        "Document indexed",
      );
      return "indexed";
    }
    // Lease expired and another consumer took over: its outcome counts.
    log.warn({ attempts, result: "lease_lost" }, "Document index result not recorded: lease lost");
    return "lease_lost";
  } catch (error) {
    // Writing the outcome failed (PostgreSQL). The row keeps our lease; the retry copy finds
    // it lease_busy until the lease expires, then indexes again (idempotent, one more attempt).
    return retryLater(settings.infrastructureTier, 0, "infrastructure_retry", {
      attempts,
      err: error,
    });
  }

  async function releaseForShutdown(error: unknown): Promise<DocumentIngestOutcome> {
    if (!(await deps.documents.releaseForShutdown(documentId, leaseToken))) {
      delivery.ack();
      log.warn({ attempts, result: "lease_lost" }, "Shutdown release not recorded: lease lost");
      return "lease_lost";
    }
    delivery.requeue();
    log.warn(
      { attempts, err: error, result: "shutdown_released" },
      "Document ingest aborted by shutdown; lease released, message requeued",
    );
    return "shutdown_released";
  }

  async function handleIndexError(error: unknown): Promise<DocumentIngestOutcome> {
    const message = errorMessage(error);
    const permanent = isPermanent(error);

    if (permanent || attempts >= settings.maxAttempts) {
      const outcome: DocumentIngestOutcome = permanent ? "failed" : "exhausted";
      const recorded = await deps.documents.fail(documentId, leaseToken, version, message);
      delivery.ack();
      if (!recorded) {
        log.warn({ attempts, result: "lease_lost" }, "Document failure not recorded: lease lost");
        return "lease_lost";
      }
      log.error({ attempts, err: error, result: outcome }, "Document ingest failed");
      return outcome;
    }

    if (!(await deps.documents.release(documentId, leaseToken, message))) {
      delivery.ack();
      log.warn({ attempts, result: "lease_lost" }, "Document retry not recorded: lease lost");
      return "lease_lost";
    }

    return retryLater(retryTierIn(DOCUMENT_RETRY_TIERS, attempts), attempts, "retry_scheduled", {
      attempts,
      err: error,
    });
  }
}
