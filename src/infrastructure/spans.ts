import {
  context as otelContext,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type SpanOptions,
} from "@opentelemetry/api";

// Manual spans (P6.2) on @opentelemetry/api only: without the SDK the tracer is a no-op.
// getTracer() before the SDK registers returns a ProxyTracer that delegates once it does.
//
// Span data rules (6.4 reviews them): attributes are ids, counts and outcomes — never
// prompts, review text, movie descriptions or keys. Exceptions are recorded with message +
// stack: the same text that already goes to the logs (`err`) and review_jobs.last_error.
// LAB: simplified — upstream SDK messages are not sanitized; 6.4 checks what they contain.

export const tracer = trace.getTracer("movies");

/**
 * Runs `fn` in a new active span (child of `parent`, default: the active context). A throw
 * is recorded and marks the span ERROR, then rethrown; the span always ends.
 */
export async function withSpan<T>(
  name: string,
  options: SpanOptions,
  fn: (span: Span) => Promise<T>,
  parent: Context = otelContext.active(),
): Promise<T> {
  return tracer.startActiveSpan(name, options, parent, async (span) => {
    try {
      return await fn(span);
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}
