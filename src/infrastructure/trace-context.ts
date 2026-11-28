import { context, propagation, ROOT_CONTEXT, type Context } from "@opentelemetry/api";

// Trace context across the outbox (P6.2): captured in the transaction that writes the
// message_outbox row, restored by the relay as the parent of the broker publish.
//
// The carrier is whatever the global propagator writes (W3C: traceparent, tracestate).
// @opentelemetry/api only: without the SDK the propagator is a no-op → nothing is captured.
//
// LAB: simplified — parent-child keeps API → worker in one trace even when the relay
// publishes minutes later (retries, broker down). Production often uses a span link instead,
// so a long-delayed publish doesn't stretch the original trace.

export interface TraceCarrier {
  traceparent: string;
  tracestate?: string;
}

// Whitelist: the NodeSDK default propagator is tracecontext + baggage, and baggage comes from
// the client's HTTP headers (up to ~8 KB, possibly PII) — it must not be persisted in
// message_outbox or forwarded to the broker. Length caps: traceparent version 00 is 55
// chars; 512 for tracestate is the W3C propagation cap. The api's TraceState already drops a
// longer one on inject/extract — the caps here are defense in depth for what is read back
// from the (untyped jsonb) column, not something the W3C propagator would ever write.
const MAX_TRACEPARENT_LENGTH = 55;
const MAX_TRACESTATE_LENGTH = 512;

/** Only the W3C trace-context fields, length-capped; null when traceparent is unusable. */
function toTraceCarrier(source: Record<string, unknown>): TraceCarrier | null {
  const { traceparent, tracestate } = source;
  if (typeof traceparent !== "string" || traceparent.length > MAX_TRACEPARENT_LENGTH) {
    return null;
  }
  return typeof tracestate === "string" &&
    tracestate.length > 0 &&
    tracestate.length <= MAX_TRACESTATE_LENGTH
    ? { traceparent, tracestate }
    : { traceparent };
}

/** Carrier for the active context, or null when there is nothing to propagate. */
export function captureTraceContext(): TraceCarrier | null {
  const injected: Record<string, unknown> = {};
  propagation.inject(context.active(), injected);
  return toTraceCarrier(injected);
}

/**
 * Context to run the publish in. Unknown / malformed values (the column is untyped jsonb)
 * yield ROOT_CONTEXT: the publish starts a new trace instead of failing the message.
 */
export function restoreTraceContext(stored: unknown): Context {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
    return ROOT_CONTEXT;
  }
  const carrier = toTraceCarrier(stored as Record<string, unknown>);
  return carrier === null ? ROOT_CONTEXT : propagation.extract(ROOT_CONTEXT, carrier);
}
