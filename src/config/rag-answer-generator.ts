import { z } from "zod";

// Answer generator selection of the API process (P7.6). Separate from env.ts like
// review-generator.ts. Like env.ts, this module does NOT load `.env`.
//
//   RAG_ANSWER_GENERATOR       stub (default) | fault
//   RAG_FAULT_LATENCY_MS       fault only: delay per Gemini call (attempt), default 2000
//   RAG_FAULT_FAILURE_RATE     fault only: share of calls failing with 503 (0..1), default 0
//
// No value here turns on real Gemini calls: "stub" = Gemini stub (gemini-stub.ts), "fault" =
// a fake SDK client (fault-gemini.client.ts). Real calls need `{ geminiStub: false }` in code.

const RagAnswerGeneratorEnvSchema = z.object({
  RAG_ANSWER_GENERATOR: z.enum(["stub", "fault"]).default("stub"),
  RAG_FAULT_LATENCY_MS: z.coerce.number().int().min(0).max(120_000).default(2_000),
  RAG_FAULT_FAILURE_RATE: z.coerce.number().min(0).max(1).default(0),
});

export type RagAnswerGeneratorConfig =
  | { readonly kind: "stub" }
  | { readonly kind: "fault"; readonly latencyMs: number; readonly failureRate: number };

export function loadRagAnswerGeneratorConfig(
  source: NodeJS.ProcessEnv,
): RagAnswerGeneratorConfig {
  const result = RagAnswerGeneratorEnvSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid RAG answer generator configuration: ${details}`);
  }

  const env = result.data;

  if (env.RAG_ANSWER_GENERATOR === "stub") {
    return Object.freeze({ kind: "stub" });
  }

  // LAB: fault injection exists for local exercises (P7.6) only.
  if (source.NODE_ENV === "production") {
    throw new Error(
      "Invalid RAG answer generator configuration: RAG_ANSWER_GENERATOR=fault is dev-only",
    );
  }

  return Object.freeze({
    kind: "fault",
    latencyMs: env.RAG_FAULT_LATENCY_MS,
    failureRate: env.RAG_FAULT_FAILURE_RATE,
  });
}

export const ragAnswerGeneratorConfig: RagAnswerGeneratorConfig = loadRagAnswerGeneratorConfig(
  process.env,
);
