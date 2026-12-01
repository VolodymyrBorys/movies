import { logs, trace, type Logger, type LoggerProvider, type TracerProvider } from "@opentelemetry/api";
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  TracerProvider as SdkTracerProvider,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { flushTracing, shutdownTracing } from "./tracing.ts";

// Real SDK provider + BatchSpanProcessor (the processor NodeSDK uses for OTLP); only the
// exporter is in-memory. The schedule delay is long, so a span stays buffered until
// shutdownTracing() flushes it — the behavior under test.

const LONG_DELAY = { scheduledDelayMillis: 60_000, exportTimeoutMillis: 60_000 };

function register(provider: TracerProvider): void {
  if (!trace.setGlobalTracerProvider(provider)) throw new Error("global provider already set");
}

afterEach(() => {
  trace.disable();
  logs.disable();
});

// Logger provider double: @opentelemetry/sdk-logs is only a transitive dependency, and what
// is under test here is shutdownTracing() calling shutdown() on the registered provider, not
// the SDK's batching (the span tests above cover that with the real processor).
function registerLoggerProvider(shutdown: () => Promise<void>): { shutdownCalls: number } {
  const state = { shutdownCalls: 0 };
  const provider: LoggerProvider & { shutdown(): Promise<void> } = {
    getLogger: (): Logger => ({ emit: () => {}, enabled: () => false }),
    shutdown: () => {
      state.shutdownCalls += 1;
      return shutdown();
    },
  };
  if (!logs.setGlobalLoggerProvider(provider)) throw new Error("global logger provider already set");
  return state;
}

describe("shutdownTracing", () => {
  it("is a no-op when no SDK provider is registered", async () => {
    await expect(shutdownTracing()).resolves.toEqual({ outcome: "disabled" });
  });

  it("exports spans still buffered in the batch processor", async () => {
    const exporter = new InMemorySpanExporter();
    // InMemorySpanExporter.shutdown() clears what it collected; keep it for the assertion.
    exporter.shutdown = async () => {};
    register(
      new SdkTracerProvider({ spanProcessors: [new BatchSpanProcessor({ exporter, ...LONG_DELAY })] }),
    );

    trace.getTracer("test").startSpan("in-flight request").end();
    expect(exporter.getFinishedSpans()).toHaveLength(0);

    await expect(shutdownTracing()).resolves.toEqual({ outcome: "ok" });
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual(["in-flight request"]);
  });

  it("gives up after the timeout when the export hangs", async () => {
    // Export never calls back: a collector that accepts the connection and never answers.
    const hanging: SpanExporter = {
      export(_spans: ReadableSpan[]): void {},
      shutdown: async () => {},
    };
    register(
      new SdkTracerProvider({ spanProcessors: [new BatchSpanProcessor({ exporter: hanging, ...LONG_DELAY })] }),
    );
    trace.getTracer("test").startSpan("stuck").end();

    const startedAt = Date.now();
    await expect(shutdownTracing(50)).resolves.toEqual({ outcome: "timeout" });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("reports a failing shutdown instead of throwing", async () => {
    const failure = new Error("exporter shutdown failed");
    const provider = new SdkTracerProvider();
    // Plain function, not vi.fn(): Vitest spies attach handlers to returned promises.
    provider.shutdown = () => Promise.reject(failure);
    register(provider);

    await expect(shutdownTracing()).resolves.toEqual({ outcome: "error", error: failure });
  });

  it("shuts down the logger provider together with the tracer provider", async () => {
    register(new SdkTracerProvider());
    const loggerProvider = registerLoggerProvider(async () => {});

    await expect(shutdownTracing()).resolves.toEqual({ outcome: "ok" });
    expect(loggerProvider.shutdownCalls).toBe(1);
  });

  it("shuts down a logger provider registered without a tracer provider", async () => {
    const loggerProvider = registerLoggerProvider(async () => {});

    await expect(shutdownTracing()).resolves.toEqual({ outcome: "ok" });
    expect(loggerProvider.shutdownCalls).toBe(1);
  });

  it("reports a failing logger provider shutdown", async () => {
    const failure = new Error("log exporter shutdown failed");
    register(new SdkTracerProvider());
    registerLoggerProvider(() => Promise.reject(failure));

    await expect(shutdownTracing()).resolves.toEqual({ outcome: "error", error: failure });
  });

  it("times out on a hanging logger provider even when spans flushed", async () => {
    register(new SdkTracerProvider());
    registerLoggerProvider(() => new Promise<void>(() => {}));

    await expect(shutdownTracing(50)).resolves.toEqual({ outcome: "timeout" });
  });
});

describe("flushTracing", () => {
  function recordingLogger(): { warn(obj: object, msg: string): void; lines: string[] } {
    const lines: string[] = [];
    return { lines, warn: (_obj, msg) => void lines.push(msg) };
  }

  it("returns the outcome and stays quiet when spans were exported", async () => {
    register(new SdkTracerProvider());
    const log = recordingLogger();

    await expect(flushTracing(log)).resolves.toBe("ok");
    expect(log.lines).toEqual([]);
  });

  it("warns and returns 'timeout' so the caller can exit explicitly", async () => {
    const provider = new SdkTracerProvider();
    provider.shutdown = () => new Promise<void>(() => {});
    register(provider);
    const log = recordingLogger();

    await expect(flushTracing(log, 20)).resolves.toBe("timeout");
    expect(log.lines).toEqual(["Telemetry flush timed out; buffered spans/log records dropped"]);
  });

  it("warns on a failing shutdown", async () => {
    const provider = new SdkTracerProvider();
    provider.shutdown = () => Promise.reject(new Error("boom"));
    register(provider);
    const log = recordingLogger();

    await expect(flushTracing(log)).resolves.toBe("error");
    expect(log.lines).toEqual(["Telemetry flush failed; buffered spans/log records dropped"]);
  });
});
