import { describe, expect, it, vi } from "vitest";
import {
  assertDocumentIngestTopology,
  assertMediaTranscodeTopology,
  assertReviewConsumerTopology,
  DEAD_LETTER_EXCHANGE,
  DOCUMENT_RETRY_TIERS,
  DOCUMENTS_INGEST_DEAD_LETTER_QUEUE,
  DOCUMENTS_INGEST_DELIVERY_LIMIT,
  DOCUMENTS_INGEST_QUEUE,
  EVENTS_EXCHANGE,
  MEDIA_TRANSCODE_RETRY_TIERS,
  REVIEW_RETRY_TIERS,
  retryTierFor,
  retryTierIn,
  REVIEWS_DEAD_LETTER_QUEUE,
  REVIEWS_DELIVERY_LIMIT,
  REVIEWS_QUEUE,
  type TopologyChannel,
} from "./topology.ts";

function fakeChannel() {
  const channel = {
    assertExchange: vi.fn(async () => ({ exchange: "" })),
    assertQueue: vi.fn(async () => ({ queue: "", messageCount: 0, consumerCount: 0 })),
    bindQueue: vi.fn(async () => ({})),
  };
  return { channel, asTopology: channel as unknown as TopologyChannel };
}

function queueArgs(
  channel: ReturnType<typeof fakeChannel>["channel"],
  queue: string,
): Record<string, unknown> | undefined {
  const call = channel.assertQueue.mock.calls.find((args: unknown[]) => args[0] === queue) as
    | [string, { durable: boolean; arguments: Record<string, unknown> }]
    | undefined;
  expect(call?.[1].durable).toBe(true);
  return call?.[1].arguments;
}

const AT_LEAST_ONCE = {
  "x-dead-letter-strategy": "at-least-once",
  "x-overflow": "reject-publish",
};

describe("assertReviewConsumerTopology", () => {
  it("declares the work queue: quorum, delivery limit, at-least-once DLX, bound to review.requested", async () => {
    const { channel, asTopology } = fakeChannel();

    await assertReviewConsumerTopology(asTopology);

    expect(channel.assertExchange).toHaveBeenCalledWith(EVENTS_EXCHANGE, "topic", { durable: true });
    expect(queueArgs(channel, REVIEWS_QUEUE)).toEqual({
      "x-queue-type": "quorum",
      "x-delivery-limit": REVIEWS_DELIVERY_LIMIT,
      "x-dead-letter-exchange": DEAD_LETTER_EXCHANGE,
      "x-dead-letter-routing-key": REVIEWS_QUEUE,
      ...AT_LEAST_ONCE,
    });
    expect(channel.bindQueue).toHaveBeenCalledWith(REVIEWS_QUEUE, EVENTS_EXCHANGE, "review.requested");
  });

  it("declares the DLX and a quorum DLQ bound by the work queue name", async () => {
    const { channel, asTopology } = fakeChannel();

    await assertReviewConsumerTopology(asTopology);

    expect(channel.assertExchange).toHaveBeenCalledWith(DEAD_LETTER_EXCHANGE, "direct", {
      durable: true,
    });
    expect(queueArgs(channel, REVIEWS_DEAD_LETTER_QUEUE)).toEqual({ "x-queue-type": "quorum" });
    expect(channel.bindQueue).toHaveBeenCalledWith(
      REVIEWS_DEAD_LETTER_QUEUE,
      DEAD_LETTER_EXCHANGE,
      REVIEWS_QUEUE,
    );
  });

  it("declares one TTL retry queue per tier that dead-letters back to the work queue", async () => {
    const { channel, asTopology } = fakeChannel();

    await assertReviewConsumerTopology(asTopology);

    for (const tier of REVIEW_RETRY_TIERS) {
      expect(queueArgs(channel, tier.queue)).toEqual({
        "x-queue-type": "quorum",
        "x-message-ttl": tier.delayMs,
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": REVIEWS_QUEUE,
        ...AT_LEAST_ONCE,
      });
    }
  });
});

describe("retryTierFor", () => {
  it.each([
    [0, 10_000],
    [1, 10_000],
    [2, 30_000],
    [3, 120_000],
    [4, 300_000],
    [9, 300_000],
  ])("failed attempt %i → %i ms", (attempt, delayMs) => {
    expect(retryTierFor(attempt).delayMs).toBe(delayMs);
  });
});

// Literal values on purpose: a queue re-declared with different arguments fails with 406, so
// any change here must be a deliberate one (delete the queue first).
describe("review queue arguments (pinned literals)", () => {
  it("are unchanged since P5.4", async () => {
    const { channel, asTopology } = fakeChannel();

    await assertReviewConsumerTopology(asTopology);

    expect(channel.assertQueue.mock.calls).toEqual([
      ["reviews.generate.dlq", { durable: true, arguments: { "x-queue-type": "quorum" } }],
      [
        "reviews.generate",
        {
          durable: true,
          arguments: {
            "x-queue-type": "quorum",
            "x-delivery-limit": 10,
            "x-dead-letter-exchange": "movies.dlx",
            "x-dead-letter-routing-key": "reviews.generate",
            ...AT_LEAST_ONCE,
          },
        },
      ],
      ...[
        ["reviews.generate.retry.10s", 10_000],
        ["reviews.generate.retry.30s", 30_000],
        ["reviews.generate.retry.2m", 120_000],
        ["reviews.generate.retry.5m", 300_000],
      ].map(([queue, ttl]) => [
        queue,
        {
          durable: true,
          arguments: {
            "x-queue-type": "quorum",
            "x-message-ttl": ttl,
            "x-dead-letter-exchange": "",
            "x-dead-letter-routing-key": "reviews.generate",
            ...AT_LEAST_ONCE,
          },
        },
      ]),
    ]);
    expect(channel.bindQueue.mock.calls).toEqual([
      ["reviews.generate.dlq", "movies.dlx", "reviews.generate"],
      ["reviews.generate", "movies.events", "review.requested"],
    ]);
  });
});

describe("assertMediaTranscodeTopology (V2: declared, consumer in V3)", () => {
  it("declares media.transcode bound to video.uploaded, its DLQ and three retry tiers", async () => {
    const { channel, asTopology } = fakeChannel();

    await assertMediaTranscodeTopology(asTopology);

    expect(queueArgs(channel, "media.transcode")).toEqual({
      "x-queue-type": "quorum",
      "x-delivery-limit": 10,
      "x-dead-letter-exchange": DEAD_LETTER_EXCHANGE,
      "x-dead-letter-routing-key": "media.transcode",
      ...AT_LEAST_ONCE,
    });
    expect(channel.bindQueue).toHaveBeenCalledWith("media.transcode", EVENTS_EXCHANGE, "video.uploaded");
    expect(queueArgs(channel, "media.transcode.dlq")).toEqual({ "x-queue-type": "quorum" });
    expect(channel.bindQueue).toHaveBeenCalledWith("media.transcode.dlq", DEAD_LETTER_EXCHANGE, "media.transcode");
    expect(MEDIA_TRANSCODE_RETRY_TIERS.map((tier) => [tier.queue, tier.delayMs])).toEqual([
      ["media.transcode.retry.30s", 30_000],
      ["media.transcode.retry.2m", 120_000],
      ["media.transcode.retry.10m", 600_000],
    ]);
    for (const tier of MEDIA_TRANSCODE_RETRY_TIERS) {
      expect(queueArgs(channel, tier.queue)).toEqual({
        "x-queue-type": "quorum",
        "x-message-ttl": tier.delayMs,
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": "media.transcode",
        ...AT_LEAST_ONCE,
      });
    }
  });
});

describe("assertDocumentIngestTopology", () => {
  it("declares documents.ingest: quorum, delivery limit, at-least-once DLX, bound to document.ingest.requested", async () => {
    const { channel, asTopology } = fakeChannel();

    await assertDocumentIngestTopology(asTopology);

    expect(DOCUMENTS_INGEST_QUEUE).toBe("documents.ingest");
    expect(DOCUMENTS_INGEST_DELIVERY_LIMIT).toBe(10);
    expect(queueArgs(channel, DOCUMENTS_INGEST_QUEUE)).toEqual({
      "x-queue-type": "quorum",
      "x-delivery-limit": 10,
      "x-dead-letter-exchange": DEAD_LETTER_EXCHANGE,
      "x-dead-letter-routing-key": "documents.ingest",
      ...AT_LEAST_ONCE,
    });
    expect(channel.bindQueue).toHaveBeenCalledWith(
      "documents.ingest",
      EVENTS_EXCHANGE,
      "document.ingest.requested",
    );
  });

  it("declares its own DLQ bound by the work queue name and three TTL retry queues", async () => {
    const { channel, asTopology } = fakeChannel();

    await assertDocumentIngestTopology(asTopology);

    expect(queueArgs(channel, DOCUMENTS_INGEST_DEAD_LETTER_QUEUE)).toEqual({ "x-queue-type": "quorum" });
    expect(channel.bindQueue).toHaveBeenCalledWith(
      "documents.ingest.dlq",
      DEAD_LETTER_EXCHANGE,
      "documents.ingest",
    );
    expect(DOCUMENT_RETRY_TIERS.map((tier) => [tier.queue, tier.delayMs])).toEqual([
      ["documents.ingest.retry.10s", 10_000],
      ["documents.ingest.retry.1m", 60_000],
      ["documents.ingest.retry.5m", 300_000],
    ]);
    for (const tier of DOCUMENT_RETRY_TIERS) {
      expect(queueArgs(channel, tier.queue)).toEqual({
        "x-queue-type": "quorum",
        "x-message-ttl": tier.delayMs,
        "x-dead-letter-exchange": "",
        "x-dead-letter-routing-key": "documents.ingest",
        ...AT_LEAST_ONCE,
      });
    }
  });

  it("shares no queue with the review topology", async () => {
    const reviews = fakeChannel();
    const documents = fakeChannel();

    await assertReviewConsumerTopology(reviews.asTopology);
    await assertDocumentIngestTopology(documents.asTopology);

    const names = (calls: unknown[][]) => new Set(calls.map((args) => args[0]));
    const reviewQueues = names(reviews.channel.assertQueue.mock.calls);
    for (const queue of names(documents.channel.assertQueue.mock.calls)) {
      expect(reviewQueues.has(queue)).toBe(false);
    }
  });
});

describe("retryTierIn", () => {
  it.each([
    [0, 10_000],
    [1, 10_000],
    [2, 60_000],
    [3, 300_000],
    [7, 300_000],
  ])("document failed attempt %i → %i ms", (attempt, delayMs) => {
    expect(retryTierIn(DOCUMENT_RETRY_TIERS, attempt).delayMs).toBe(delayMs);
  });

  it("rejects an empty tier list", () => {
    expect(() => retryTierIn([], 1)).toThrow(/empty/);
  });
});
