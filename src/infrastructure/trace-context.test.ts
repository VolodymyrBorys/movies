import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  context,
  createTraceState,
  propagation,
  ROOT_CONTEXT,
  trace,
  TraceFlags,
} from "@opentelemetry/api";
import { captureTraceContext, restoreTraceContext } from "./trace-context.ts";
import {
  installTestTracingGlobals,
  TEST_SPAN_ID,
  TEST_TRACE_ID,
  TEST_TRACEPARENT,
  testParentContext,
} from "../test/otel-test-context.ts";

describe("trace context without a propagator (tracing off)", () => {
  // Context manager registered, so the active span IS visible: null comes from the missing
  // propagator, not from context.with() being a no-op.
  let teardown: () => void;
  beforeAll(() => {
    teardown = installTestTracingGlobals({ propagator: false });
  });
  afterAll(() => teardown());

  it("captures nothing → NULL column", () => {
    const captured = context.with(testParentContext(), () => {
      expect(trace.getSpanContext(context.active())?.traceId).toBe(TEST_TRACE_ID);
      return captureTraceContext();
    });
    expect(captured).toBeNull();
  });
});

describe("trace context with a propagator", () => {
  let teardown: () => void;
  beforeAll(() => {
    teardown = installTestTracingGlobals();
  });
  afterAll(() => teardown());

  function spanContextWithState(tracestate: string) {
    return trace.setSpanContext(ROOT_CONTEXT, {
      traceId: TEST_TRACE_ID,
      spanId: TEST_SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
      traceState: createTraceState(tracestate),
    });
  }

  it("captures the active span as a carrier", () => {
    expect(context.with(testParentContext(), captureTraceContext)).toEqual({
      traceparent: TEST_TRACEPARENT,
    });
  });

  it("keeps tracestate but never baggage (client-controlled, possibly PII)", () => {
    const withBaggage = propagation.setBaggage(
      spanContextWithState("vendor=abc"),
      propagation.createBaggage({ "user.email": { value: "someone@example.com" } }),
    );
    expect(context.with(withBaggage, captureTraceContext)).toEqual({
      traceparent: TEST_TRACEPARENT,
      tracestate: "vendor=abc",
    });
  });

  it("captures nothing outside a span", () => {
    expect(captureTraceContext()).toBeNull();
  });

  it("restores the stored carrier as a remote parent", () => {
    const span = trace.getSpanContext(restoreTraceContext({ traceparent: TEST_TRACEPARENT }));
    expect(span).toMatchObject({ traceId: TEST_TRACE_ID, spanId: TEST_SPAN_ID, isRemote: true });
  });

  it("restores only the trace-context fields (stored baggage is not activated)", () => {
    const restored = restoreTraceContext({ traceparent: TEST_TRACEPARENT, baggage: "user=x" });
    expect(trace.getSpanContext(restored)?.traceId).toBe(TEST_TRACE_ID);
    expect(propagation.getBaggage(restored)).toBeUndefined();
  });

  it.each([
    ["NULL column", null],
    ["array", [TEST_TRACEPARENT]],
    ["non-string traceparent", { traceparent: 1 }],
    ["oversized traceparent", { traceparent: `${TEST_TRACEPARENT}-extra` }],
    ["string", TEST_TRACEPARENT],
  ])("falls back to ROOT_CONTEXT for %s", (_name, stored) => {
    expect(restoreTraceContext(stored)).toBe(ROOT_CONTEXT);
  });

  it("ignores the caller's active context (the relay loop must not leak into the trace)", () => {
    const restored = context.with(testParentContext(), () => restoreTraceContext(null));
    expect(trace.getSpanContext(restored)).toBeUndefined();
  });
});
