import { EventEmitter } from "node:events";
import type { ChannelModel, ConsumeMessage, Options } from "amqplib";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueConsumer, type QueueConsumerOptions, type QueueDelivery } from "./queue-consumer.ts";
import type { TopologyChannel } from "./topology.ts";

// The channel lifecycle, settle, retry publish and drain are covered through ReviewConsumer
// (review-consumer.test.ts). This file checks only what the options change (P7.4).

type OnMessage = (message: ConsumeMessage | null) => void;

class FakeChannel extends EventEmitter {
  onMessage: OnMessage | null = null;
  readonly published: { routingKey: string; options: Options.Publish }[] = [];
  readonly nacked: boolean[] = [];

  prefetch = vi.fn(async () => ({}));
  consume = vi.fn(async (_queue: string, onMessage: OnMessage) => {
    this.onMessage = onMessage;
    return { consumerTag: "ctag" };
  });
  close = vi.fn(async () => {
    this.emit("close");
  });

  ack(): void {}

  nack(_message: ConsumeMessage, _allUpTo: boolean, requeue: boolean): void {
    this.nacked.push(requeue);
  }

  publish(
    _exchange: string,
    routingKey: string,
    _content: Buffer,
    options: Options.Publish,
    callback: (err: unknown) => void,
  ): boolean {
    this.published.push({ routingKey, options });
    setImmediate(() => callback(null));
    return true;
  }

  deliver(): void {
    this.onMessage?.({
      content: Buffer.from("{}"),
      fields: { deliveryTag: 1, redelivered: false },
      properties: { messageId: "m-1", headers: {} },
    } as unknown as ConsumeMessage);
  }
}

const logger = pino({ level: "silent" });

async function open(handler: (delivery: QueueDelivery) => Promise<unknown>, extra: Partial<QueueConsumerOptions> = {}) {
  const channel = new FakeChannel();
  const model = Object.assign(new EventEmitter(), {
    createConfirmChannel: vi.fn(async () => channel),
  }) as unknown as ChannelModel;
  const assertTopology = vi.fn(async (_channel: TopologyChannel) => undefined);
  const consumer = new QueueConsumer(handler, logger, {
    name: "Test consumer",
    queue: "things.do",
    assertTopology,
    failedAttemptHeader: "x-thing-failed-attempt",
    prefetch: 3,
    requeueDelayMs: 100,
    ...extra,
  });
  await consumer.open(model);
  return { channel, assertTopology, consumer };
}

describe("QueueConsumer options", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("declares the given topology on the channel, then consumes the given queue with the given prefetch", async () => {
    const { channel, assertTopology } = await open(async () => undefined);

    expect(assertTopology).toHaveBeenCalledWith(channel);
    expect(channel.prefetch).toHaveBeenCalledWith(3);
    expect(channel.consume).toHaveBeenCalledWith("things.do", expect.any(Function), { noAck: false });
  });

  it("puts the failed attempt into the configured header of a retry copy", async () => {
    const deliveries: QueueDelivery[] = [];
    const { channel } = await open(async (delivery) => {
      deliveries.push(delivery);
    });
    channel.deliver();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));

    await expect(deliveries[0]?.publishRetry({ queue: "things.do.retry.1m", delayMs: 60_000 }, 2)).resolves.toBe(
      true,
    );

    expect(channel.published[0]?.routingKey).toBe("things.do.retry.1m");
    expect(channel.published[0]?.options.headers).toEqual({
      "x-retry-id": expect.any(String),
      "x-thing-failed-attempt": 2,
    });
  });

  it("calls onHandlerThrew and requeues after the pause when the handler throws", async () => {
    const onHandlerThrew = vi.fn();
    const { channel } = await open(
      async () => {
        throw new Error("bug");
      },
      { onHandlerThrew },
    );

    channel.deliver();
    await vi.advanceTimersByTimeAsync(99);
    expect(onHandlerThrew).toHaveBeenCalledOnce();
    expect(channel.nacked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(channel.nacked).toEqual([true]);
  });

  it("still requeues without an onHandlerThrew hook", async () => {
    const { channel, consumer } = await open(async () => {
      throw new Error("bug");
    });

    channel.deliver();
    await vi.advanceTimersByTimeAsync(100);

    expect(channel.nacked).toEqual([true]);
    expect(consumer.inFlightCount()).toBe(0);
  });
});
