import { randomUUID } from "node:crypto";
import type { ChannelModel, RecoveringChannelModel } from "amqplib";
import { createClient } from "redis";
import { config } from "./config/env.ts";
import { rabbitMqConfig, RabbitMqNotConfiguredError } from "./config/rabbitmq.ts";
import { ragConfig } from "./config/rag.ts";
import { logger as rootLogger } from "./infrastructure/logger.ts";
import { documentIngestDeliveriesTotal, metricsRegistry } from "./infrastructure/metrics.ts";
import { startMetricsServer, type MetricsServer } from "./infrastructure/metrics-server.ts";
import { PG } from "./infrastructure/postgres.ts";
import { connectRabbitMq } from "./infrastructure/rabbitmq.ts";
import { REDIS_OPTIONS } from "./infrastructure/redis.ts";
import { flushTracing } from "./infrastructure/tracing.ts";
import { loadReviewGeneratorConfig } from "./config/review-generator.ts";
import { PublishChannel } from "./messaging/publish-channel.ts";
import { QueueConsumer } from "./messaging/queue-consumer.ts";
import { ReviewConsumer } from "./messaging/review-consumer.ts";
import {
  assertDocumentIngestTopology,
  assertMediaTranscodeTopology,
  DOCUMENTS_INGEST_QUEUE,
  type TopologyChannel,
} from "./messaging/topology.ts";
import { documentIngestionRepository } from "./modules/documents/document-ingestion.repository.ts";
import { qdrantDocumentService } from "./modules/rag/vector-store/qdrant-document.service.ts";
import { createReviewGenerator } from "./modules/reviews/review-generator.ts";
import { reviewJobProcessingRepository } from "./modules/reviews/review-job-processing.repository.ts";
import {
  createReviewStreamPublisher,
  RedisReviewStreamSink,
} from "./modules/reviews/review-stream.ts";
import {
  DOCUMENT_INGEST_SETTINGS,
  handleDocumentIngestDelivery,
} from "./workers/document-ingest-handler.ts";
import { startOutboxRelay, stopOutboxRelay } from "./workers/outbox-relay-runner.ts";
import { startOutboxRetention, stopOutboxRetention } from "./workers/outbox-retention-runner.ts";
import {
  handleReviewDelivery,
  REVIEW_CONSUMER_SETTINGS,
  REVIEW_PREFETCH,
} from "./workers/review-handler.ts";

// Worker process (P5): the only process that talks to RabbitMQ. The API writes to
// message_outbox; this process relays it (P5.3), consumes review jobs (P5.4) and, with RAG
// configured for Ollama embeddings, document ingestion requests (P7.4). It also deletes done
// rows of both outbox tables after 7 days (P3.1c, every 10 min).
//
//   npm run worker      (= node --env-file-if-exists=.env src/worker.ts)
//
// Graceful shutdown (P5.6): drain the review consumer (cancel, wait for in-flight up to
// drainTimeoutMs, then abort the generations: jobs released with the attempt refunded,
// messages requeued) and, in parallel, stop the relay after its current batch; then close
// channels, connection, PG and /metrics. SIGKILL / the force-exit timer skip all of this:
// leases expire and the next delivery takes the job over (one attempt spent).
// /metrics on WORKER_METRICS_PORT (P5.5). `npm run worker` sets SERVICE_NAME=movies-worker
// (logs and the metrics `service` label); started without it, the worker warns.

const logger = rootLogger.child({ component: "worker" });

if (config.serviceName !== "movies-worker") {
  logger.warn(
    { serviceName: config.serviceName },
    "SERVICE_NAME is not movies-worker: logs and metrics are labelled as another service",
  );
}
// Applied at scrape time: also covers metrics registered by modules imported above.
metricsRegistry.setDefaultLabels({ service: config.serviceName });

if (rabbitMqConfig === null) {
  throw new RabbitMqNotConfiguredError();
}
const { url } = rabbitMqConfig;

const reviewGeneratorConfig = loadReviewGeneratorConfig(process.env);
const reviewGenerator = createReviewGenerator(reviewGeneratorConfig);
const instanceId = randomUUID();
const workerId = `review-consumer-${instanceId}`;

const publishChannel = new PublishChannel(logger.child({ component: "publish-channel" }));
// Root-logger child: a nested child() would write `component` twice.
const reviewLogger = rootLogger.child({ component: "review-consumer" });
// Aborted when the shutdown drain times out: in-flight generations stop, jobs are released.
const shutdownController = new AbortController();

// Live review text (2026-12-13, review-stream.ts): the worker's only Redis use. Own client,
// not RedisService: that one bumps the movies list version on every connect (API concern).
// Same options as the API (100 ms command timeout, reconnect with jitter, no offline queue).
// Optional at runtime: connect is not awaited and never fails the startup; while Redis is
// down, appends are skipped (`review_stream_publish_total{outcome="skipped"}`).
const streamLogger = rootLogger.child({ component: "review-stream" });
const streamRedis = createClient(REDIS_OPTIONS);
streamRedis.on("error", (err: unknown) => {
  // Emitted on every failed reconnect attempt as well (≤ one per 3 s backoff).
  streamLogger.warn({ err }, "Review stream Redis client error");
});
const reviewStream = createReviewStreamPublisher(new RedisReviewStreamSink(streamRedis), streamLogger);
const reviewConsumer = new ReviewConsumer(
  (delivery) =>
    handleReviewDelivery(delivery, {
      jobs: reviewJobProcessingRepository,
      generator: reviewGenerator,
      workerId,
      logger: reviewLogger,
      shutdownSignal: shutdownController.signal,
      stream: reviewStream,
    }),
  reviewLogger,
  {
    prefetch: REVIEW_PREFETCH[reviewGeneratorConfig.kind],
    requeueDelayMs: REVIEW_CONSUMER_SETTINGS.requeueDelayMs,
  },
);

// Document ingestion (P7.4) embeds with the active profile and writes to Qdrant. Only with
// Ollama: the Gemini embedding stub refuses documents (every message would fail permanently).
// Without the consumer the queue topology is still declared, so requests wait in
// `documents.ingest` instead of being returned to the relay as unroutable.
const documentIngestionEnabled = ragConfig !== null && ragConfig.embedding.provider === "ollama";
const documentLogger = rootLogger.child({ component: "document-consumer" });
const documentConsumer = documentIngestionEnabled
  ? new QueueConsumer(
      (delivery) =>
        handleDocumentIngestDelivery(delivery, {
          documents: documentIngestionRepository,
          indexer: qdrantDocumentService,
          workerId: `document-consumer-${instanceId}`,
          logger: documentLogger,
          shutdownSignal: shutdownController.signal,
        }),
      documentLogger,
      {
        name: "Document consumer",
        queue: DOCUMENTS_INGEST_QUEUE,
        assertTopology: assertDocumentIngestTopology,
        failedAttemptHeader: "x-document-failed-attempt",
        prefetch: DOCUMENT_INGEST_SETTINGS.prefetch,
        requeueDelayMs: DOCUMENT_INGEST_SETTINGS.requeueDelayMs,
        onHandlerThrew: () => documentIngestDeliveriesTotal.inc({ outcome: "handler_threw" }),
      },
    )
  : null;

/**
 * Topology only (no consumer): own short-lived channel; never rejects, so a failure (e.g. 406)
 * doesn't fail the recovery setup and stop the relay. Not retried until the next reconnect.
 */
async function assertDocumentTopologyOnly(model: ChannelModel): Promise<void> {
  try {
    const channel = await model.createChannel();
    try {
      await assertDocumentIngestTopology(channel);
    } finally {
      await channel.close().catch(() => undefined);
    }
  } catch (error) {
    documentLogger.error({ err: error }, "Document ingest topology declaration failed");
  }
}

/** Same as assertDocumentTopologyOnly, for any work queue declared without a consumer. */
async function assertTopologyOnly(
  model: ChannelModel,
  assertTopology: (channel: TopologyChannel) => Promise<void>,
  name: string,
): Promise<void> {
  try {
    const channel = await model.createChannel();
    try {
      await assertTopology(channel);
    } finally {
      await channel.close().catch(() => undefined);
    }
  } catch (error) {
    logger.error({ err: error }, `${name} topology declaration failed`);
  }
}

let connection: RecoveringChannelModel | null = null;
let metricsServer: MetricsServer | null = null;

let isShuttingDown = false;
let started = false;

async function start(): Promise<void> {
  // First: `up{job="movies-worker"}` should mean "the process runs", also while it is still
  // waiting for PostgreSQL or the broker. A taken port fails the startup (exit 1).
  metricsServer = await startMetricsServer(
    metricsRegistry,
    config.worker.metricsPort,
    logger.child({ component: "metrics-server" }),
  );
  if (isShuttingDown) return;

  await PG.start();
  if (isShuttingDown) return;

  // Not awaited: retries in the background (reconnectStrategy) without blocking the startup.
  streamRedis.connect().catch((err: unknown) => {
    streamLogger.warn({ err }, "Review stream Redis connect failed; live review text off");
  });

  // Rejects after the startup retry budget (~15 s) → exit 1 below.
  connection = await connectRabbitMq({
    url,
    connectionName: "movies-worker",
    logger,
    // Re-run after every reconnect: channels and consumers die with the connection.
    // Only the publish channel can fail the setup: a consumer topology error (e.g. 406) is
    // retried by the consumer itself, so it doesn't take the outbox relay down with it.
    setup: async (model) => {
      await publishChannel.open(model);
      await reviewConsumer.start(model);
      if (documentConsumer !== null) await documentConsumer.start(model);
      else await assertDocumentTopologyOnly(model);
      // V2: video.uploaded waits in media.transcode until the V3 consumer exists.
      await assertTopologyOnly(model, assertMediaTranscodeTopology, "Media transcode");
    },
  });
  if (isShuttingDown) return;

  startOutboxRelay(() => publishChannel.current());
  startOutboxRetention();
  started = true;
  if (documentConsumer === null) {
    logger.warn(
      { embeddingProvider: ragConfig?.embedding.provider ?? null },
      "Document ingestion consumer disabled (needs RAG config with EMBEDDING_PROVIDER=ollama); requests wait in the queue",
    );
  }
  logger.info(
    {
      reviewGenerator: reviewGeneratorConfig.kind,
      reviewPrefetch: REVIEW_PREFETCH[reviewGeneratorConfig.kind],
      documentIngestion: documentConsumer !== null,
      workerId,
    },
    "Worker started",
  );
}

async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (!started) {
    // Signal or failure during startup (PG or broker connect, up to ~15 s): nothing is in
    // flight yet, and a pending connect attempt would keep the process alive after a
    // graceful close. Release PG (may not have started) and exit right away.
    logger.warn({ reason }, "Worker stopping during startup");
    await PG.closeConnection().catch(() => undefined);
    if (streamRedis.isOpen) streamRedis.destroy();
    await metricsServer?.close().catch(() => undefined);
    await flushTracing(logger);
    process.exit(exitCode);
  }

  logger.info({ reason }, "Worker shutting down");

  // Drains (25 s) + abort grace (5 s) of both consumers run in parallel with the relay batch
  // (deadline 10 s); leave 10 s for closing connections.
  const forceExitMs =
    Math.max(
      REVIEW_CONSUMER_SETTINGS.drainTimeoutMs + REVIEW_CONSUMER_SETTINGS.drainAbortGraceMs,
      DOCUMENT_INGEST_SETTINGS.drainTimeoutMs + DOCUMENT_INGEST_SETTINGS.drainAbortGraceMs,
    ) + 10_000;
  const forceExitTimer = setTimeout(() => {
    logger.fatal({ forceExitMs }, "Worker shutdown timed out");
    process.exit(1);
  }, forceExitMs);
  forceExitTimer.unref();

  try {
    // Independent: each consumer settles on its own channel, the relay on the publish
    // channel. One shared abort: the first drain that times out aborts both consumers' work
    // (LAB: simplified — the other consumer's handlers are then released early).
    const abortInFlight = () => shutdownController.abort(new Error("worker shutting down"));
    await Promise.all([
      reviewConsumer.drain({
        timeoutMs: REVIEW_CONSUMER_SETTINGS.drainTimeoutMs,
        abortGraceMs: REVIEW_CONSUMER_SETTINGS.drainAbortGraceMs,
        abortInFlight,
      }),
      documentConsumer?.drain({
        timeoutMs: DOCUMENT_INGEST_SETTINGS.drainTimeoutMs,
        abortGraceMs: DOCUMENT_INGEST_SETTINGS.drainAbortGraceMs,
        abortInFlight,
      }),
      stopOutboxRelay(),
      stopOutboxRetention(),
    ]);
    await publishChannel.close();
    if (connection !== null) await connection.close();
    // After the drain: the last `end` appends are done. destroy() = no wait for the server.
    if (streamRedis.isOpen) streamRedis.destroy();
    await PG.closeConnection();
    // Last: scrapes keep working while the worker drains.
    if (metricsServer !== null) await metricsServer.close();
    process.exitCode = exitCode;
  } catch (error) {
    logger.fatal({ err: error }, "Error during worker shutdown");
    process.exitCode = 1;
  } finally {
    // Last, also after a failed shutdown: spans of the drained deliveries are still
    // buffered. Bounded (3 s, within the 10 s left for closing) and never throws.
    const flush = await flushTracing(logger);
    clearTimeout(forceExitTimer);
    // A timed-out export keeps ref'd timers alive (tracing.ts); exit with the code set above.
    if (flush === "timeout") process.exit();
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
process.on("SIGINT", () => void shutdown("SIGINT", 0));

process.on("uncaughtExceptionMonitor", (error, origin) => {
  logger.fatal({ err: error, origin }, "Uncaught exception; worker will terminate");
});

process.on("unhandledRejection", (reason) => {
  logger.fatal(
    { reason: reason instanceof Error ? reason : String(reason) },
    "Unhandled promise rejection",
  );
  void shutdown("unhandledRejection", 1);
});

try {
  await start();
} catch (error) {
  logger.fatal({ err: error }, "Worker failed to start");
  await shutdown("startup failed", 1);
}
