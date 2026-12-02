import type { Span } from "@opentelemetry/api";
import {
  ragStageDuration,
  type RagStageOperation,
} from "../../infrastructure/metrics.ts";
import type { RagStage } from "./rag.errors.ts";
import { withRagSpan } from "./rag-spans.ts";

/**
 * Runs one pipeline stage, records its wall time and wraps it in the span `rag <stage>`
 * (P7.1). Outcome "cancelled" when the caller's signal aborted (the stage itself didn't
 * fail), "error" otherwise — the same value in the metric and the span attribute.
 */
export async function timeStage<T>(
  labels: { stage: RagStage; operation: RagStageOperation },
  signal: AbortSignal | undefined,
  run: (span: Span) => Promise<T>,
): Promise<T> {
  const end = ragStageDuration.startTimer(labels);

  try {
    const result = await withRagSpan(
      `rag ${labels.stage}`,
      { "rag.stage": labels.stage, "rag.operation": labels.operation },
      signal,
      run,
    );
    end({ outcome: "ok" });
    return result;
  } catch (error: unknown) {
    end({ outcome: signal?.aborted ? "cancelled" : "error" });
    throw error;
  }
}
