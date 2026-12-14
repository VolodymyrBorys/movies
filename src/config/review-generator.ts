import { z } from "zod";
import { httpUrl } from "./rag.ts";

// Review generator selection for the worker process (P5.4; `ollama` added 2026-12-13, owner:
// local qwen by default, switched in config only — the UI knows nothing about it). Separate
// from env.ts: only the worker reads it. Like env.ts, this module does NOT load `.env`.
//
//   REVIEW_GENERATOR             ollama (default) | gemini | fake
//   OLLAMA_URL                   ollama: shared with the agent and RAG, default http://127.0.0.1:11434
//   OLLAMA_CHAT_MODEL            ollama: shared with the agent, default qwen3:8b
//   REVIEW_OLLAMA_TIMEOUT_MS     ollama: one model call, default 60000 (< the 90 s generation
//                                deadline of the review handler, so a slow call is retried once)
//   REVIEW_FAKE_LATENCY_MS       fake only: delay per generation, default 2000
//   REVIEW_FAKE_FAILURE_RATE     fake only: share of transient 503 failures (0..1), default 0
//
// `gemini` runs the real Gemini review service with the Gemini stub ON
// (src/modules/rag/gemini-stub.ts): no value here turns on billable calls; real Gemini needs
// `{ geminiStub: false }` in code (owner rule, 2026-11-22).

export const REVIEW_GENERATOR_KINDS = ["ollama", "gemini", "fake"] as const;

const ReviewGeneratorEnvSchema = z.object({
  REVIEW_GENERATOR: z.enum(REVIEW_GENERATOR_KINDS).default("ollama"),
  OLLAMA_URL: httpUrl.default("http://127.0.0.1:11434"),
  OLLAMA_CHAT_MODEL: z.string().trim().min(1).default("qwen3:8b"),
  REVIEW_OLLAMA_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(85_000).default(60_000),
  REVIEW_FAKE_LATENCY_MS: z.coerce.number().int().min(0).max(120_000).default(2_000),
  REVIEW_FAKE_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),
});

export type ReviewGeneratorConfig =
  | {
      readonly kind: "ollama";
      readonly url: string;
      readonly model: string;
      readonly timeoutMs: number;
    }
  | { readonly kind: "gemini" }
  | { readonly kind: "fake"; readonly latencyMs: number; readonly failureRate: number };

export function loadReviewGeneratorConfig(source: NodeJS.ProcessEnv): ReviewGeneratorConfig {
  const result = ReviewGeneratorEnvSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid review generator configuration: ${details}`);
  }

  const env = result.data;

  switch (env.REVIEW_GENERATOR) {
    case "ollama":
      return Object.freeze({
        kind: "ollama",
        url: env.OLLAMA_URL,
        model: env.OLLAMA_CHAT_MODEL,
        timeoutMs: env.REVIEW_OLLAMA_TIMEOUT_MS,
      });
    case "gemini":
      return Object.freeze({ kind: "gemini" });
    case "fake":
      // LAB: the fake generator exists for local exercises (P5.7) only.
      if (source.NODE_ENV === "production") {
        throw new Error("Invalid review generator configuration: REVIEW_GENERATOR=fake is dev-only");
      }
      return Object.freeze({
        kind: "fake",
        latencyMs: env.REVIEW_FAKE_LATENCY_MS,
        failureRate: env.REVIEW_FAKE_FAILURE_RATE,
      });
  }
}
