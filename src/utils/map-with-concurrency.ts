/**
 * `Promise.all(items.map(fn))` with at most `limit` calls of `fn` in flight. Results keep the
 * order of `items`.
 *
 * On the first rejection the returned promise rejects with that error and no new call starts;
 * calls already in flight run to completion (their results are dropped) — pass them an
 * AbortSignal if they must stop. Same failure semantics as Promise.all otherwise.
 *
 * Written by hand on purpose (no p-limit): the bound is the mechanism being studied (2026-12-13,
 * Ollama contention).
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }

  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;

  async function runner(): Promise<void> {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index] as T, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, runner);
  await Promise.all(runners);
  return results;
}
