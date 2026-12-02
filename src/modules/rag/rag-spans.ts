import { SpanStatusCode, type Attributes, type Span } from "@opentelemetry/api";
import { tracer } from "../../infrastructure/spans.ts";

// RAG spans (P7.1). Same data rules as src/infrastructure/spans.ts: attributes are counts,
// stages, outcomes and statuses — never the query, question, prompt, chunk text or answer.

export type RagSpanOutcome = "ok" | "error" | "cancelled";

/**
 * `signal.reason` as a bounded attribute value: our reason classes
 * (RequestDeadlineExceededError, ClientDisconnectedError, ServerShuttingDownError) or a
 * DOMException name (AbortError, TimeoutError). Never the message.
 */
export function abortReasonName(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason.name : "unknown";
}

/**
 * Marks a finished-with-error span. After the caller's signal aborted, the failure is the
 * caller's decision, not a fault of this stage: outcome "cancelled" + abort reason, status
 * stays UNSET, no exception event. A deadline still shows as an error on the HTTP server
 * span (504); a client disconnect (499) does not.
 */
export function markRagSpanFailure(
  span: Span,
  error: unknown,
  signal: AbortSignal | undefined,
): RagSpanOutcome {
  if (signal?.aborted) {
    span.setAttributes({
      "rag.outcome": "cancelled",
      "rag.abort_reason": abortReasonName(signal),
    });
    return "cancelled";
  }

  span.setAttribute("rag.outcome", "error");
  span.recordException(error instanceof Error ? error : String(error));
  span.setStatus({ code: SpanStatusCode.ERROR });
  return "error";
}

/** Runs `fn` in a new active span; outcome attribute + failure handling as above. */
export function withRagSpan<T>(
  name: string,
  attributes: Attributes,
  signal: AbortSignal | undefined,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await fn(span);
      span.setAttribute("rag.outcome", "ok");
      return result;
    } catch (error: unknown) {
      markRagSpanFailure(span, error, signal);
      throw error;
    } finally {
      span.end();
    }
  });
}
