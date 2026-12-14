import { Writable } from "node:stream";
import { context, ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api";
import pino from "pino";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  installTestTracing,
  TEST_SPAN_ID,
  TEST_TRACE_ID,
  testParentContext,
} from "../test/otel-test-context.ts";

// env.ts builds `config` from process.env at import time.
vi.stubEnv("PG_DATABASE", "movies");
vi.stubEnv("PG_PRIMARY_HOST", "localhost");

const { logger, traceLogFields, LOG_REDACT } = await import("./logger.ts");

const tracing = installTestTracing();
afterAll(() => tracing.teardown());

const tracer = trace.getTracer("logger-test");

/** Same mixin as `logger`, lines captured in memory. */
function captureLogger(): {
  log: pino.Logger;
  raw: () => string;
  lines: () => Record<string, unknown>[];
} {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const log = pino({ mixin: traceLogFields }, destination);
  const lines = () =>
    chunks
      .join("")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { log, raw: () => chunks.join(""), lines };
}

describe("traceLogFields", () => {
  // Wiring without the SDK (unit tests don't use --import). With the SDK the ESM patching
  // wraps logger[mixinSym] (instrumentation-pino merges its own, here empty, result), so
  // this identity check holds only in this setup.
  it("is the mixin of the app logger", () => {
    const mixin: unknown = (logger as unknown as Record<symbol, unknown>)[pino.symbols.mixinSym];
    expect(mixin).toBe(traceLogFields);
  });

  it("returns no fields outside a span", () => {
    expect(traceLogFields()).toEqual({});
  });

  it("returns the ids of the active span", () => {
    tracer.startActiveSpan("work", (span) => {
      const { traceId, spanId } = span.spanContext();
      expect(traceLogFields()).toEqual({ trace_id: traceId, span_id: spanId, trace_flags: "01" });
      span.end();
    });
  });

  it("uses the child span inside a span restored from a remote parent", () => {
    tracer.startActiveSpan("child", {}, testParentContext(), (span) => {
      const fields = traceLogFields();
      expect(fields.trace_id).toBe(TEST_TRACE_ID);
      expect(fields.span_id).toBe(span.spanContext().spanId);
      expect(fields.span_id).not.toBe(TEST_SPAN_ID);
      span.end();
    });
  });

  it("keeps the ids of an ended span that is still the active context", () => {
    // pino-http logs on `close`, possibly after the http instrumentation ended the span.
    tracer.startActiveSpan("ended", (span) => {
      span.end();
      expect(traceLogFields()).toEqual({
        trace_id: span.spanContext().traceId,
        span_id: span.spanContext().spanId,
        trace_flags: "01",
      });
    });
  });

  it("logs unsampled spans with trace_flags 00", () => {
    const unsampled = trace.wrapSpanContext({
      traceId: TEST_TRACE_ID,
      spanId: TEST_SPAN_ID,
      traceFlags: TraceFlags.NONE,
    });
    const fields = context.with(trace.setSpan(ROOT_CONTEXT, unsampled), traceLogFields);
    expect(fields).toEqual({ trace_id: TEST_TRACE_ID, span_id: TEST_SPAN_ID, trace_flags: "00" });
  });

  it("returns no fields for an invalid span context", () => {
    const invalid = trace.wrapSpanContext({
      traceId: "0".repeat(32),
      spanId: "0".repeat(16),
      traceFlags: TraceFlags.SAMPLED,
    });
    expect(context.with(trace.setSpan(ROOT_CONTEXT, invalid), traceLogFields)).toEqual({});
  });
});

describe("log lines", () => {
  it("carry the ids inside a span and none outside, also on child loggers", () => {
    const { log, lines } = captureLogger();
    log.info("outside");
    tracer.startActiveSpan("work", (span) => {
      log.child({ requestId: "r1" }).info("inside");
      span.end();
    });
    const [outside, inside] = lines();
    expect(outside).not.toHaveProperty("trace_id");
    expect(outside).not.toHaveProperty("span_id");
    expect(inside).toMatchObject({ requestId: "r1", trace_flags: "01" });
    expect(inside?.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(inside?.span_id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("censor secret headers, incl. hyphenated names in dot notation", () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const log = pino({ redact: LOG_REDACT }, destination);
    const secrets = {
      authorization: "Bearer s-auth",
      cookie: "__Host-sid=s-cookie",
      "x-api-key": "s-api-key",
      "x-canary-key": "s-canary-key",
    };
    log.info({
      req: { headers: { ...secrets, "x-canary": "always" } },
      res: { headers: { "set-cookie": "__Host-sid=s-set-cookie" } },
    });
    const raw = chunks.join("");
    for (const value of [...Object.values(secrets), "__Host-sid=s-set-cookie"]) {
      expect(raw).not.toContain(value);
    }
    const line = JSON.parse(raw) as {
      req: { headers: Record<string, string> };
      res: { headers: Record<string, string> };
    };
    expect(line.req.headers).toEqual({
      authorization: "[REDACTED]",
      cookie: "[REDACTED]",
      "x-api-key": "[REDACTED]",
      "x-canary-key": "[REDACTED]",
      "x-canary": "always",
    });
    expect(line.res.headers["set-cookie"]).toBe("[REDACTED]");
  });

  it("let an explicit field win over the mixin (one key in the line)", () => {
    const { log, raw, lines } = captureLogger();
    tracer.startActiveSpan("work", (span) => {
      log.info({ trace_id: "explicit" }, "inside");
      span.end();
    });
    const [line] = lines();
    expect(line?.trace_id).toBe("explicit");
    // JSON.parse keeps the last duplicate key, so count in the raw line.
    expect(raw().match(/"trace_id":/g)).toHaveLength(1);
  });
});
