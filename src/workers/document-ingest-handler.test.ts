import pino from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode } from "@opentelemetry/api";
import {
  DOCUMENT_INGEST_OUTCOMES,
  documentIngestChunksTotal,
  documentIngestDeliveriesTotal,
  documentIngestDuration,
} from "../infrastructure/metrics.ts";
import { metricValue } from "../test/metric-value.ts";
import { installTestTracing, type TestTracing } from "../test/otel-test-context.ts";
import type { QueueDelivery } from "../messaging/queue-consumer.ts";
import { DOCUMENT_RETRY_TIERS, type RetryTier } from "../messaging/topology.ts";
import type {
  DocumentClaimResult,
  DocumentIngestion,
} from "../modules/documents/document-ingestion.repository.ts";
import { RagInputError, RagUpstreamError } from "../modules/rag/rag.errors.ts";
import type {
  ReplaceDocumentChunksInput,
  ReplaceDocumentChunksResult,
} from "../modules/rag/vector-store/qdrant-document.service.ts";
import {
  DOCUMENT_INGEST_SETTINGS,
  handleDocumentIngestDelivery,
  type DocumentIndexer,
} from "./document-ingest-handler.ts";

const DOCUMENT_ID = "0b8a4c1e-9d2f-4a3b-8c5d-6e7f8091a2b3";
const WORKER_ID = "document-consumer-test";
const LEASE_TOKEN = `${WORKER_ID}:claim-1`;
const CONTENT = "# Title\n\nFirst paragraph with enough text to be a chunk of its own.\n";
const logger = pino({ level: "silent" });

const [TIER_10S, TIER_1M] = DOCUMENT_RETRY_TIERS;

function body(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ schemaVersion: 1, documentId: DOCUMENT_ID, version: 2, ...overrides }));
}

type Action = "ack" | "dead_letter" | "requeue" | `retry:${string}`;

class FakeDelivery implements QueueDelivery {
  readonly actions: Action[] = [];
  readonly messageId = "msg-1";
  readonly redelivered = false;
  readonly content: Buffer;
  retryConfirmed = true;

  constructor(content: Buffer = body()) {
    this.content = content;
  }

  ack(): void {
    this.actions.push("ack");
  }
  deadLetter(): void {
    this.actions.push("dead_letter");
  }
  requeue(): void {
    this.actions.push("requeue");
  }
  async publishRetry(tier: RetryTier): Promise<boolean> {
    this.actions.push(`retry:${tier.queue}`);
    return this.retryConfirmed;
  }
}

function claimed(attempts = 1): DocumentClaimResult {
  return { kind: "claimed", attempts, leaseToken: LEASE_TOKEN, source: "docs/a.md", content: CONTENT };
}

const INDEXED: ReplaceDocumentChunksResult = {
  collection: "technical_documents_nomic",
  chunkCount: 1,
  pointIds: ["p-0"],
};

/** Records the call order across repository, indexer and delivery. */
function setup(
  options: {
    claim?: DocumentClaimResult | Error;
    index?: ReplaceDocumentChunksResult | Error;
    complete?: boolean | Error;
    release?: boolean | Error;
    releaseForShutdown?: boolean | Error;
    fail?: boolean | Error;
    shutdownSignal?: AbortSignal;
    retryConfirmed?: boolean;
    content?: Buffer;
  } = {},
) {
  const calls: string[] = [];
  const answer = <T>(name: string, value: T | Error | undefined, fallback: T) => {
    calls.push(name);
    const resolved = value ?? fallback;
    return resolved instanceof Error ? Promise.reject(resolved) : Promise.resolve(resolved);
  };

  const documents: DocumentIngestion = {
    claim: vi.fn(() => answer("claim", options.claim, claimed())),
    complete: vi.fn(() => answer("complete", options.complete, true)),
    release: vi.fn(() => answer("release", options.release, true)),
    releaseForShutdown: vi.fn(() => answer("releaseForShutdown", options.releaseForShutdown, true)),
    fail: vi.fn(() => answer("fail", options.fail, true)),
  };
  const replaceDocumentChunks = vi.fn(
    (_input: ReplaceDocumentChunksInput, _signal?: AbortSignal) => answer("index", options.index, INDEXED),
  );
  const indexer: DocumentIndexer = { replaceDocumentChunks };

  const delivery = new FakeDelivery(options.content);
  if (options.retryConfirmed !== undefined) delivery.retryConfirmed = options.retryConfirmed;

  const run = () =>
    handleDocumentIngestDelivery(delivery, {
      documents,
      indexer,
      workerId: WORKER_ID,
      logger,
      ...(options.shutdownSignal !== undefined ? { shutdownSignal: options.shutdownSignal } : {}),
    });

  return { calls, documents, replaceDocumentChunks, delivery, run };
}

afterEach(() => vi.useRealTimers());

describe("handleDocumentIngestDelivery", () => {
  describe("message validation", () => {
    it("dead-letters an invalid body without touching the DB", async () => {
      const { calls, delivery, run } = setup({ content: Buffer.from("{not json") });

      await expect(run()).resolves.toBe("invalid_message");
      expect(delivery.actions).toEqual(["dead_letter"]);
      expect(calls).toEqual([]);
    });
  });

  describe("claim outcomes (no indexing)", () => {
    it.each<[string, DocumentClaimResult, string, Action[]]>([
      ["missing", { kind: "missing" }, "document_missing", ["ack"]],
      ["superseded", { kind: "superseded", messageVersion: 2, currentVersion: 3 }, "superseded", ["ack"]],
      ["duplicate (indexed)", { kind: "duplicate", reason: "indexed" }, "duplicate", ["ack"]],
      ["duplicate (failed)", { kind: "duplicate", reason: "failed" }, "duplicate", ["ack"]],
      ["exhausted", { kind: "exhausted", attempts: 5 }, "exhausted", ["ack"]],
      [
        "invalid_version",
        { kind: "invalid_version", messageVersion: 9, currentVersion: 2 },
        "invalid_message",
        ["dead_letter"],
      ],
    ])("%s", async (_name, claim, outcome, actions) => {
      const { calls, delivery, run } = setup({ claim });

      await expect(run()).resolves.toBe(outcome);
      expect(delivery.actions).toEqual(actions);
      expect(calls).toEqual(["claim"]);
    });

    it("lease_busy: retry copy in the lease-busy tier, then ack", async () => {
      const { delivery, run } = setup({ claim: { kind: "lease_busy", attempts: 1 } });

      await expect(run()).resolves.toBe("lease_busy");
      expect(delivery.actions).toEqual([`retry:${TIER_1M?.queue}`, "ack"]);
    });

    it("passes the message's document and version plus the settings to claim", async () => {
      const { documents, run } = setup();

      await run();

      expect(documents.claim).toHaveBeenCalledWith(DOCUMENT_ID, 2, {
        workerId: WORKER_ID,
        leaseSeconds: DOCUMENT_INGEST_SETTINGS.leaseSeconds,
        maxAttempts: DOCUMENT_INGEST_SETTINGS.maxAttempts,
      });
    });
  });

  describe("claimed", () => {
    it("chunks the claimed content, indexes it for the message's version, records it, then acks", async () => {
      const { calls, documents, replaceDocumentChunks, delivery, run } = setup();

      await expect(run()).resolves.toBe("indexed");

      expect(calls).toEqual(["claim", "index", "complete"]);
      expect(delivery.actions).toEqual(["ack"]);
      const input = replaceDocumentChunks.mock.calls[0]?.[0];
      expect(input).toMatchObject({ documentId: DOCUMENT_ID, documentVersion: 2, source: "docs/a.md" });
      expect(input?.chunks.map((chunk) => chunk.chunkIndex)).toEqual(
        input?.chunks.map((_chunk, index) => index),
      );
      expect(input?.chunks.map((chunk) => chunk.content).join("")).toContain("First paragraph");
      expect(replaceDocumentChunks.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
      expect(documents.complete).toHaveBeenCalledWith(DOCUMENT_ID, LEASE_TOKEN, {
        version: 2,
        chunkCount: 1,
        collection: "technical_documents_nomic",
      });
    });

    it("lease lost at complete: acks (the new owner's outcome counts)", async () => {
      const { delivery, run } = setup({ complete: false });

      await expect(run()).resolves.toBe("lease_lost");
      expect(delivery.actions).toEqual(["ack"]);
    });

    it("complete throws (PostgreSQL): infrastructure retry, no ack before the copy", async () => {
      const { delivery, run } = setup({ complete: new Error("connection terminated") });

      await expect(run()).resolves.toBe("infrastructure_retry");
      expect(delivery.actions).toEqual([`retry:${TIER_10S?.queue}`, "ack"]);
    });
  });

  describe("index errors", () => {
    it.each([
      ["RagInputError", new RagInputError("Chunk 0 has empty content")],
      ["non-retryable upstream", new RagUpstreamError("embed", "model not found", { retryable: false })],
    ])("permanent (%s): marks the version failed and acks", async (_name, error) => {
      const { calls, documents, delivery, run } = setup({ index: error });

      await expect(run()).resolves.toBe("failed");
      expect(calls).toEqual(["claim", "index", "fail"]);
      expect(documents.fail).toHaveBeenCalledWith(DOCUMENT_ID, LEASE_TOKEN, 2, error.message);
      expect(delivery.actions).toEqual(["ack"]);
    });

    it("transient: releases the lease and schedules a retry by attempt", async () => {
      const error = new RagUpstreamError("index", "Qdrant 503", { retryable: true });
      const { calls, documents, delivery, run } = setup({ claim: claimed(2), index: error });

      await expect(run()).resolves.toBe("retry_scheduled");
      expect(calls).toEqual(["claim", "index", "release"]);
      expect(documents.release).toHaveBeenCalledWith(DOCUMENT_ID, LEASE_TOKEN, "Qdrant 503");
      expect(delivery.actions).toEqual([`retry:${TIER_1M?.queue}`, "ack"]);
    });

    it("transient on the last attempt: exhausted, marked failed, acked", async () => {
      const { calls, delivery, run } = setup({
        claim: claimed(DOCUMENT_INGEST_SETTINGS.maxAttempts),
        index: new Error("fetch failed"),
      });

      await expect(run()).resolves.toBe("exhausted");
      expect(calls).toEqual(["claim", "index", "fail"]);
      expect(delivery.actions).toEqual(["ack"]);
    });

    it("lease lost at fail or release: acks", async () => {
      const permanent = setup({ index: new RagInputError("bad"), fail: false });
      await expect(permanent.run()).resolves.toBe("lease_lost");
      expect(permanent.delivery.actions).toEqual(["ack"]);

      const transient = setup({ index: new Error("fetch failed"), release: false });
      await expect(transient.run()).resolves.toBe("lease_lost");
      expect(transient.delivery.actions).toEqual(["ack"]);
    });

    it("retry copy not published: requeues after the pause", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { delivery, run } = setup({ index: new Error("fetch failed"), retryConfirmed: false });

      const pending = run();
      await vi.advanceTimersByTimeAsync(DOCUMENT_INGEST_SETTINGS.requeueDelayMs - 1);
      expect(delivery.actions).toEqual([`retry:${TIER_10S?.queue}`]);
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toBe("requeued");
      expect(delivery.actions).toEqual([`retry:${TIER_10S?.queue}`, "requeue"]);
    });

    it("claim throws (PostgreSQL): infrastructure retry with no attempt", async () => {
      const { delivery, run } = setup({ claim: new Error("ECONNREFUSED") });

      await expect(run()).resolves.toBe("infrastructure_retry");
      expect(delivery.actions).toEqual([`retry:${TIER_10S?.queue}`, "ack"]);
    });
  });

  describe("shutdown (as reviews, P5.6)", () => {
    it("aborts the indexing signal and releases with the attempt refunded, then requeues", async () => {
      const controller = new AbortController();
      const { calls, replaceDocumentChunks, delivery, run } = setup({ shutdownSignal: controller.signal });
      replaceDocumentChunks.mockImplementationOnce((_input, signal) => {
        calls.push("index");
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      });

      const pending = run();
      await vi.waitFor(() => expect(calls).toContain("index"));
      controller.abort(new Error("worker shutting down"));

      await expect(pending).resolves.toBe("shutdown_released");
      expect(calls).toEqual(["claim", "index", "releaseForShutdown"]);
      expect(delivery.actions).toEqual(["requeue"]);
    });

    it("shutdown release with the lease lost: acks", async () => {
      const controller = new AbortController();
      controller.abort();
      const { delivery, run } = setup({
        shutdownSignal: controller.signal,
        index: new Error("aborted"),
        releaseForShutdown: false,
      });

      await expect(run()).resolves.toBe("lease_lost");
      expect(delivery.actions).toEqual(["ack"]);
    });
  });

  it("settles every delivery exactly once on every path", async () => {
    const cases = [
      setup(),
      setup({ claim: { kind: "missing" } }),
      setup({ index: new RagInputError("bad") }),
      setup({ index: new Error("fetch failed") }),
      setup({ complete: false }),
    ];
    for (const { run, delivery } of cases) {
      await run();
      expect(delivery.actions.filter((action) => !action.startsWith("retry:"))).toHaveLength(1);
    }
  });
});

describe("document ingest metrics (P7.4 step 5)", () => {
  it("pre-creates every outcome at 0", async () => {
    const { values } = await documentIngestDeliveriesTotal.get();
    const outcomes = new Set(values.map((value) => value.labels.outcome));
    for (const outcome of DOCUMENT_INGEST_OUTCOMES) expect(outcomes.has(outcome)).toBe(true);
  });

  it("counts the returned outcome once per delivery", async () => {
    const before = await metricValue(documentIngestDeliveriesTotal, { outcome: "failed" });
    const { run } = setup({ index: new RagInputError("bad") });

    await run();

    expect(await metricValue(documentIngestDeliveriesTotal, { outcome: "failed" })).toBe(before + 1);
  });

  it("counts written chunks only when the index result was recorded", async () => {
    const before = await metricValue(documentIngestChunksTotal, {});
    await setup({ index: { ...INDEXED, chunkCount: 3 } }).run();
    await setup({ index: { ...INDEXED, chunkCount: 5 }, complete: false }).run();

    expect(await metricValue(documentIngestChunksTotal, {})).toBe(before + 3);
  });

  it("times indexing by outcome; no timing without a claim", async () => {
    const count = (outcome: string) => metricValue(documentIngestDuration, { outcome }, "_count");
    const ok = await count("ok");
    const error = await count("error");

    await setup().run();
    await setup({ index: new Error("fetch failed") }).run();
    await setup({ claim: { kind: "missing" } }).run();

    expect(await count("ok")).toBe(ok + 1);
    expect(await count("error")).toBe(error + 1);
  });
});

describe("document ingest spans (P7.4 step 5)", () => {
  let tracing: TestTracing;
  beforeAll(() => {
    tracing = installTestTracing();
  });
  afterAll(() => tracing.teardown());
  beforeEach(() => tracing.reset());

  const byName = (name: string) => tracing.spans().find((span) => span.name === name);

  it("records claim and index under the delivery span; ids and counts only, never the text", async () => {
    await setup().run();

    const deliverySpan = byName("document ingest delivery");
    expect(deliverySpan?.attributes).toEqual({
      "document.id": DOCUMENT_ID,
      "document.version": 2,
      "document.ingest.outcome": "indexed",
    });
    const deliveryId = deliverySpan?.spanContext().spanId;
    expect(byName("document ingest claim")?.parentSpanContext?.spanId).toBe(deliveryId);
    expect(byName("document ingest claim")?.attributes).toEqual({
      "document.ingest.claim.result": "claimed",
      "document.ingest.attempt": 1,
    });
    expect(byName("document ingest index")?.parentSpanContext?.spanId).toBe(deliveryId);
    expect(byName("document ingest index")?.attributes).toEqual({
      "document.ingest.attempt": 1,
      "document.ingest.chunks": 1,
      "document.ingest.collection": "technical_documents_nomic",
    });

    const values = tracing.spans().flatMap((span) => Object.values(span.attributes).map(String));
    expect(values.some((value) => value.includes("First paragraph"))).toBe(false);
    expect(values).not.toContain("docs/a.md");
  });

  it("marks a failed index run ERROR and records the retry publish", async () => {
    await setup({ index: new Error("fetch failed") }).run();

    expect(byName("document ingest index")?.status.code).toBe(SpanStatusCode.ERROR);
    expect(byName("document ingest retry")?.attributes).toEqual({
      "document.ingest.retry.queue": TIER_10S?.queue,
      "document.ingest.retry.failed_attempt": 1,
      "document.ingest.retry.reason": "retry_scheduled",
      "document.ingest.retry.published": true,
    });
    expect(byName("document ingest delivery")?.attributes["document.ingest.outcome"]).toBe("retry_scheduled");
  });
});
