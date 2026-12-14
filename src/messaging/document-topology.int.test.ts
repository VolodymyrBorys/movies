import { connect, type Channel, type ChannelModel, type GetMessage } from "amqplib";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rabbitMqConfig } from "../config/rabbitmq.ts";
import { DOCUMENT_INGEST_REQUESTED_ROUTING_KEY } from "../modules/documents/document-messages.ts";
import { amqpVhost } from "../test/integration-env.ts";
import { QueueConsumer, type QueueDelivery } from "./queue-consumer.ts";
import {
  assertDocumentIngestTopology,
  assertReviewConsumerTopology,
  DOCUMENT_RETRY_TIERS,
  DOCUMENTS_INGEST_DEAD_LETTER_QUEUE,
  DOCUMENTS_INGEST_DELIVERY_LIMIT,
  DOCUMENTS_INGEST_QUEUE,
  EVENTS_EXCHANGE,
  REVIEW_RETRY_TIERS,
  REVIEWS_DEAD_LETTER_QUEUE,
  REVIEWS_QUEUE,
} from "./topology.ts";

// Integration: document ingestion topology (P7.4, open item P7 #6) on a REAL broker, in the
// disposable vhost movies_test (src/test/integration-env.ts). Same shape as
// review-topology.int.test.ts, plus isolation: the two work queues share movies.events and the
// DLX `movies.dlx`, so a document message must never reach a review queue and vice versa.
// Exchanges are not deleted here (review-topology.int.test.ts recreates them; files run one
// at a time): this file deletes only its own queues and re-declares both topologies.

const DOCUMENT_QUEUES = [
  DOCUMENTS_INGEST_QUEUE,
  DOCUMENTS_INGEST_DEAD_LETTER_QUEUE,
  ...DOCUMENT_RETRY_TIERS.map((tier) => tier.queue),
];
const REVIEW_QUEUES = [
  REVIEWS_QUEUE,
  REVIEWS_DEAD_LETTER_QUEUE,
  ...REVIEW_RETRY_TIERS.map((tier) => tier.queue),
];

let model: ChannelModel;
let channel: Channel;

function rabbitUrl(): string {
  if (rabbitMqConfig === null) {
    throw new Error("RABBITMQ_URL (or TEST_RABBITMQ_URL) must be set for broker integration tests");
  }
  // Re-checked here, right before deleting anything.
  const vhost = amqpVhost(rabbitMqConfig.url);
  if (!vhost.endsWith("_test")) throw new Error(`Refusing to touch vhost "${vhost}"`);
  return rabbitMqConfig.url;
}

/** Polls basic.get until a message arrives; false after the timeout. */
async function tryWaitForMessage(queue: string, timeoutMs: number): Promise<GetMessage | false> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const message = await channel.get(queue, { noAck: false });
    if (message !== false) return message;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function waitForMessage(queue: string, timeoutMs: number): Promise<GetMessage> {
  const message = await tryWaitForMessage(queue, timeoutMs);
  if (message === false) throw new Error(`no message in ${queue} within ${timeoutMs} ms`);
  return message;
}

async function messageCount(queue: string): Promise<number> {
  return (await channel.checkQueue(queue)).messageCount;
}

function publish(routingKey: string, messageId: string): void {
  channel.publish(EVENTS_EXCHANGE, routingKey, Buffer.from("{}"), { persistent: true, messageId });
}

function firstDeath(message: GetMessage): Record<string, unknown> | undefined {
  const deaths: unknown = message.properties.headers?.["x-death"];
  return Array.isArray(deaths) ? (deaths[0] as Record<string, unknown>) : undefined;
}

beforeAll(async () => {
  model = await connect(rabbitUrl());
  channel = await model.createChannel();
  // Fresh queues: a declaration with changed arguments would fail with 406 otherwise.
  for (const queue of DOCUMENT_QUEUES) await channel.deleteQueue(queue);
  await assertDocumentIngestTopology(channel);
  // Review queues only as the isolation counterpart (purged, never deleted here).
  await assertReviewConsumerTopology(channel);
});

afterAll(async () => {
  await model?.close();
});

beforeEach(async () => {
  for (const queue of [...DOCUMENT_QUEUES, ...REVIEW_QUEUES]) await channel.purgeQueue(queue);
});

describe("document ingestion topology on a real broker", () => {
  it("is idempotent: re-declaring with the same arguments succeeds", async () => {
    await expect(assertDocumentIngestTopology(channel)).resolves.toBeUndefined();
  });

  it("routes document.ingest.requested to documents.ingest only, review.requested never there", async () => {
    publish(DOCUMENT_INGEST_REQUESTED_ROUTING_KEY, "doc-1");
    publish("review.requested", "review-1");

    const doc = await waitForMessage(DOCUMENTS_INGEST_QUEUE, 2_000);
    expect(doc.properties.messageId).toBe("doc-1");
    channel.ack(doc);
    const review = await waitForMessage(REVIEWS_QUEUE, 2_000);
    expect(review.properties.messageId).toBe("review-1");
    channel.ack(review);

    expect(await messageCount(DOCUMENTS_INGEST_QUEUE)).toBe(0);
    expect(await messageCount(REVIEWS_QUEUE)).toBe(0);
  });

  it("nack(requeue=false) dead-letters to documents.ingest.dlq, not to the review DLQ", async () => {
    publish(DOCUMENT_INGEST_REQUESTED_ROUTING_KEY, "doc-2");
    const message = await waitForMessage(DOCUMENTS_INGEST_QUEUE, 2_000);

    channel.nack(message, false, false);

    const dead = await waitForMessage(DOCUMENTS_INGEST_DEAD_LETTER_QUEUE, 2_000);
    expect(dead.properties.messageId).toBe("doc-2");
    expect(firstDeath(dead)).toMatchObject({ reason: "rejected", queue: DOCUMENTS_INGEST_QUEUE });
    channel.ack(dead);
    expect(await messageCount(REVIEWS_DEAD_LETTER_QUEUE)).toBe(0);
  });

  it("a message whose consumer keeps crashing before ack is dead-lettered (delivery-limit)", async () => {
    publish(DOCUMENT_INGEST_REQUESTED_ROUTING_KEY, "doc-3");

    // Crash emulation as in review-topology.int.test.ts: take the message unacked on a fresh
    // channel, then close the channel (a failed delivery; an explicit requeue would not count).
    let deliveries = 0;
    for (let i = 0; i < DOCUMENTS_INGEST_DELIVERY_LIMIT + 3; i++) {
      const crashing = await model.createChannel();
      const deadline = Date.now() + 1_000;
      let message: GetMessage | false = false;
      while (message === false && Date.now() < deadline) {
        message = await crashing.get(DOCUMENTS_INGEST_QUEUE, { noAck: false });
        if (message === false) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await crashing.close();
      if (message === false) break;
      deliveries++;
    }

    const dead = await waitForMessage(DOCUMENTS_INGEST_DEAD_LETTER_QUEUE, 2_000);
    expect(firstDeath(dead)).toMatchObject({ reason: "delivery_limit", queue: DOCUMENTS_INGEST_QUEUE });
    expect(deliveries).toBeGreaterThanOrEqual(DOCUMENTS_INGEST_DELIVERY_LIMIT);
    channel.ack(dead);
  });

  it(
    "a message in the first retry queue goes back to documents.ingest after the TTL",
    async () => {
      const tier = DOCUMENT_RETRY_TIERS[0];
      const sentAt = Date.now();
      channel.sendToQueue(tier.queue, Buffer.from("{}"), { persistent: true, messageId: "retry" });

      const message = await waitForMessage(DOCUMENTS_INGEST_QUEUE, tier.delayMs + 5_000);

      expect(Date.now() - sentAt).toBeGreaterThanOrEqual(tier.delayMs - 500);
      expect(message.properties.messageId).toBe("retry");
      expect(firstDeath(message)).toMatchObject({ reason: "expired", queue: tier.queue });
      channel.ack(message);
    },
    DOCUMENT_RETRY_TIERS[0].delayMs + 10_000,
  );

  it("QueueConsumer (as the worker configures it) receives the delivery; publishRetry is confirmed", async () => {
    const deliveries: QueueDelivery[] = [];
    // Same options as src/worker.ts except the handler and the logger.
    const consumer = new QueueConsumer(
      async (delivery) => {
        deliveries.push(delivery);
      },
      pino({ level: "silent" }),
      {
        name: "Document consumer",
        queue: DOCUMENTS_INGEST_QUEUE,
        assertTopology: assertDocumentIngestTopology,
        failedAttemptHeader: "x-document-failed-attempt",
        prefetch: 2,
        requeueDelayMs: 5_000,
      },
    );
    const consumerModel = await connect(rabbitUrl());

    try {
      await consumer.open(consumerModel);
      publish(DOCUMENT_INGEST_REQUESTED_ROUTING_KEY, "doc-4");

      await expect.poll(() => deliveries.length, { timeout: 2_000 }).toBe(1);
      const delivery = deliveries[0] as QueueDelivery;

      const tier = DOCUMENT_RETRY_TIERS[2];
      await expect(delivery.publishRetry(tier, 3)).resolves.toBe(true);
      delivery.ack();

      const copy = await waitForMessage(tier.queue, 2_000);
      expect(copy.properties.messageId).toBe("doc-4");
      expect(copy.properties.headers?.["x-document-failed-attempt"]).toBe(3);
      channel.ack(copy);
    } finally {
      await consumer.close();
      await consumerModel.close();
    }
  });
});
