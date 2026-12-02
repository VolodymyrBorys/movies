import { describe, expect, it } from "vitest";
import { getHttpStatus, isTransientUpstreamError } from "../rag.errors.ts";
import {
  FAULT_ANSWER_TEXT,
  FakeGeminiApiError,
  FaultGeminiClient,
} from "./fault-gemini.client.ts";

// The fake on its own, with real timers. Its use by the retry loop: gemini-generation.service.test.ts.

const params = (abortSignal?: AbortSignal) => ({
  model: "m",
  contents: "x".repeat(40),
  config: abortSignal ? { abortSignal } : {},
});

describe("FaultGeminiClient", () => {
  it("answers after the configured latency with fake usage metadata", async () => {
    const client = new FaultGeminiClient({ latencyMs: 20, failureRate: 0 });
    const startedAt = performance.now();

    const response = await client.models.generateContent(params());

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(15);
    expect(response).toEqual({
      text: FAULT_ANSWER_TEXT,
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 16 },
    });
  });

  it("fails like a Gemini 503 at the configured rate, classified as transient", async () => {
    const values = [0.2, 0.8];
    const client = new FaultGeminiClient({ latencyMs: 0, failureRate: 0.5, random: () => values.shift() ?? 1 });

    const first = await client.models.generateContent(params()).catch((e: unknown) => e);
    const second = await client.models.generateContent(params());

    expect(first).toBeInstanceOf(FakeGeminiApiError);
    expect(getHttpStatus(first)).toBe(503);
    expect(isTransientUpstreamError(first)).toBe(true);
    expect(second.text).toBe(FAULT_ANSWER_TEXT);
  });

  it("rejects promptly when the call's abortSignal fires during the latency", async () => {
    const client = new FaultGeminiClient({ latencyMs: 10_000, failureRate: 0 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("deadline")), 10);
    const startedAt = performance.now();

    await expect(client.models.generateContent(params(controller.signal))).rejects.toThrow();
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});
