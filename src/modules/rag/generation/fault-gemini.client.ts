import { setTimeout as sleep } from "node:timers/promises";
import type { GenerateContentParameters } from "@google/genai";
import type { GenerateContentClient } from "./gemini-generate.ts";

// LAB: dev-only fake of the Gemini SDK client for fault exercises (P7.6,
// RAG_ANSWER_GENERATOR=fault). It replaces only `models.generateContent`, so the real
// generateWithRetries runs: per-attempt timeout, retries with backoff, cancellation,
// rag_* metrics and spans — the code a Gemini 503 storm would hit. With the default stub
// none of it runs (the stub returns before the SDK call).
//
// Never calls Gemini. Production has no such mode (config refuses it).

export const FAULT_MODEL = "fault";
export const FAULT_ANSWER_TEXT = "Fake answer (RAG_ANSWER_GENERATOR=fault).";

export interface FaultGeminiClientOptions {
  /** Delay of every call (success or failure), cancellable by the call's abortSignal. */
  latencyMs: number;
  /** 0..1: share of calls that fail like a Gemini 503 (retryable). */
  failureRate: number;
  /** Test seam. */
  random?: () => number;
}

/** Shaped like the SDK's ApiError: `status` is what getHttpStatus() reads. */
export class FakeGeminiApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;

  constructor(status: number) {
    super(`got status: ${status} (fake, RAG_ANSWER_GENERATOR=fault)`);
    this.status = status;
  }
}

export class FaultGeminiClient implements GenerateContentClient {
  private readonly latencyMs: number;
  private readonly failureRate: number;
  private readonly random: () => number;

  constructor(options: FaultGeminiClientOptions) {
    this.latencyMs = options.latencyMs;
    this.failureRate = options.failureRate;
    this.random = options.random ?? Math.random;
  }

  readonly models = {
    generateContent: async (params: GenerateContentParameters) => {
      const signal = params.config?.abortSignal;
      // Like the SDK: an aborted call (per-attempt timeout or caller) rejects.
      await sleep(this.latencyMs, undefined, signal ? { signal } : {});

      if (this.random() < this.failureRate) {
        throw new FakeGeminiApiError(503);
      }

      const prompt = typeof params.contents === "string" ? params.contents : "";
      return {
        text: FAULT_ANSWER_TEXT,
        // LAB: fake counts (prompt chars/4, fixed output) so token panels have data; they are
        // not a cost — rag_tokens_total under this mode measures nothing real.
        usageMetadata: {
          promptTokenCount: Math.ceil(prompt.length / 4),
          candidatesTokenCount: 16,
        },
      };
    },
  };
}
