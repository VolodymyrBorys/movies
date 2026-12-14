import { setTimeout as sleep } from "node:timers/promises";
import type { ReviewGeneratorConfig } from "../../config/review-generator.ts";
import {
  movieReviewGenerationService,
  type MovieReviewInput,
  type MovieReviewResult,
} from "../rag/generation/movie-review-generation.service.ts";
import { RagUpstreamError } from "../rag/rag.errors.ts";
import { OllamaReviewGenerator } from "./ollama-review-generator.ts";

// Seam between the review consumer and whatever writes the review (P5.4).

export interface ReviewGenerationInput extends MovieReviewInput {
  /**
   * Live text (2026-12-13, review-stream.ts): called with each piece of text as it is
   * produced. Optional for generators: one that can't stream (Gemini stub) never calls it,
   * and the result is always the complete review.
   */
  onDelta?: (text: string) => void;
}

export interface ReviewGenerator {
  /** Rejects with RagUpstreamError (retryable or not), RagInputError, or an abort error. */
  generate(input: ReviewGenerationInput): Promise<MovieReviewResult>;
}

export const FAKE_REVIEW_MODEL = "fake";

export interface FakeReviewGeneratorOptions {
  latencyMs: number;
  /** 0..1: share of calls that fail like a Gemini 503 (retryable). */
  failureRate: number;
  /** Test seam. */
  random?: () => number;
}

// LAB: dev-only stand-in for a slow, flaky upstream (REVIEW_GENERATOR=fake) — lets the retry,
// DLQ and prefetch exercises (P5.7) run without billable calls. Production has no such mode.
export class FakeReviewGenerator implements ReviewGenerator {
  private readonly latencyMs: number;
  private readonly failureRate: number;
  private readonly random: () => number;

  constructor(options: FakeReviewGeneratorOptions) {
    this.latencyMs = options.latencyMs;
    this.failureRate = options.failureRate;
    this.random = options.random ?? Math.random;
  }

  async generate(input: ReviewGenerationInput): Promise<MovieReviewResult> {
    const review = `Fake review of "${input.title}" (${input.releaseYear}).`;
    const sleepOptions = input.signal ? { signal: input.signal } : {};

    if (input.onDelta === undefined) {
      // Rejects with the abort reason when the caller's deadline fires mid-"call".
      await sleep(this.latencyMs, undefined, sleepOptions);
    } else {
      // Live text: the same latency spread over word-sized pieces, like a model's stream.
      const pieces = review.match(/\S+\s*/g) ?? [review];
      for (const piece of pieces) {
        await sleep(this.latencyMs / pieces.length, undefined, sleepOptions);
        input.onDelta(piece);
      }
    }

    if (this.random() < this.failureRate) {
      throw new RagUpstreamError("generate", "Fake Gemini 503 (REVIEW_GENERATOR=fake)", {
        retryable: true,
      });
    }

    return { review, model: FAKE_REVIEW_MODEL };
  }
}

export function createReviewGenerator(config: ReviewGeneratorConfig): ReviewGenerator {
  switch (config.kind) {
    case "ollama":
      return OllamaReviewGenerator.create(config);
    case "fake":
      return new FakeReviewGenerator({
        latencyMs: config.latencyMs,
        failureRate: config.failureRate,
      });
    case "gemini":
      // Real review service with the Gemini stub on (default of MovieReviewGenerationService);
      // real calls need `new MovieReviewGenerationService({ geminiStub: false })` here.
      return movieReviewGenerationService;
  }
}
