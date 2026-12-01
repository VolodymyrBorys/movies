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
// Span data rules (reviewed in 6.4, docs/progress/tracing.md): attributes are ids, counts
// and outcomes — never prompts, review text, movie descriptions or keys. Exceptions are
// recorded with message + stack: the same text that already goes to the logs (`err`) and
// review_jobs.last_error (owner, 2026-11-28: kept, not stripped in spans only).
// LAB: simplified — upstream SDK (Gemini) messages are not sanitized in any of the three
// channels and can't be checked without live calls; sanitize them in one place for all
// three when real Gemini calls are enabled. Same caveat for the express request-handler
// span: Express 5 passes a rejected handler's error to next(), and the instrumentation
// records it as an exception event (AppError messages are fixed; SDK/PG messages are not).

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
