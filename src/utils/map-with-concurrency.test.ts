import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "./map-with-concurrency.ts";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every pending microtask/continuation run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("mapWithConcurrency", () => {
  it("never has more than `limit` calls in flight and keeps the input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 10 }, (_, i) => i);

    const result = await mapWithConcurrency(items, 3, async (item) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Later items finish first: order must still follow the input.
      await new Promise((resolve) => setTimeout(resolve, (10 - item) * 2));
      inFlight--;
      return item * 10;
    });

    expect(peak).toBe(3);
    expect(result).toEqual(items.map((i) => i * 10));
  });

  it("starts the next call only when one finishes", async () => {
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
    const started: number[] = [];

    const done = mapWithConcurrency([0, 1, 2], 2, (item) => {
      started.push(item);
      return (gates[item] as (typeof gates)[number]).promise;
    });

    await flush();
    expect(started).toEqual([0, 1]);

    gates[1]?.resolve("b");
    await flush();
    expect(started).toEqual([0, 1, 2]);

    gates[0]?.resolve("a");
    gates[2]?.resolve("c");
    await expect(done).resolves.toEqual(["a", "b", "c"]);
  });

  it("rejects with the first error and starts no new call after it", async () => {
    const gates = [deferred<number>(), deferred<number>()];
    const started: number[] = [];
    const failure = new Error("embed failed");

    const done = mapWithConcurrency([0, 1, 2, 3], 2, (item) => {
      started.push(item);
      const gate = gates[item];
      return gate ? gate.promise : Promise.resolve(item);
    });

    await flush();
    gates[0]?.reject(failure);
    await expect(done).rejects.toBe(failure);

    // The call in flight (1) finishes later; nothing new starts.
    gates[1]?.resolve(1);
    await flush();
    expect(started).toEqual([0, 1]);
  });

  it("returns [] for no items without calling fn", async () => {
    let calls = 0;
    await expect(
      mapWithConcurrency([], 2, () => {
        calls++;
        return Promise.resolve(0);
      }),
    ).resolves.toEqual([]);
    expect(calls).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects limit %s", async (limit) => {
    await expect(mapWithConcurrency([1], limit, (x) => Promise.resolve(x))).rejects.toThrow(RangeError);
  });
});
