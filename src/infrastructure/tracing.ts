import { ProxyTracerProvider, trace } from "@opentelemetry/api";

// Flush + stop of the tracer provider registered by `src/instrumentation.ts` (P6.1).
//
// The OTLP exporter sits behind a BatchSpanProcessor: spans are buffered for up to
// OTEL_BSP_SCHEDULE_DELAY (5 s) and the export timer is unref'd, so a process that exits
// without shutdown() loses the last batch — typically the spans of the request or job that
// was in flight during shutdown.
//
// Goes through @opentelemetry/api only: app code never imports the SDK or instrumentation.ts
// (that file must stay the first module loaded, via --import). Without the SDK the global
// provider is a no-op, which has no shutdown() → "disabled".
//
// LAB: simplified — the force-exit paths (process.exit(1) after the shutdown timeout) don't
// flush; production would also flush the logger provider once logs go over OTLP (6B).

export const TRACING_SHUTDOWN_TIMEOUT_MS = 3_000;

export type TracingShutdownOutcome = "ok" | "disabled" | "timeout" | "error";

export interface TracingShutdownResult {
  outcome: TracingShutdownOutcome;
  error?: unknown;
}

interface Shutdownable {
  shutdown(): Promise<void>;
}

function isShutdownable(value: unknown): value is Shutdownable {
  return (
    typeof value === "object" &&
    value !== null &&
    "shutdown" in value &&
    typeof value.shutdown === "function"
  );
}

/**
 * Exports buffered spans and stops the tracer provider. Never throws; waits at most
 * `timeoutMs` (a hung collector must not eat the shutdown budget). Call it last in the
 * shutdown sequence so the spans of the shutdown itself are exported too.
 */
export async function shutdownTracing(
  timeoutMs: number = TRACING_SHUTDOWN_TIMEOUT_MS,
): Promise<TracingShutdownResult> {
  const global: unknown = trace.getTracerProvider();
  const provider = global instanceof ProxyTracerProvider ? global.getDelegate() : global;

  if (!isShutdownable(provider)) return { outcome: "disabled" };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<TracingShutdownResult>((resolve) => {
    timer = setTimeout(() => resolve({ outcome: "timeout" }), timeoutMs);
    timer.unref();
  });

  try {
    // After a timeout the export keeps running, and its timers (BatchSpanProcessor export
    // timeout, 30 s; OTLP retry backoff) are not unref'd: they keep the process alive. On
    // "timeout" the caller must exit explicitly.
    return await Promise.race([
      provider.shutdown().then((): TracingShutdownResult => ({ outcome: "ok" })),
      timeout,
    ]);
  } catch (error) {
    return { outcome: "error", error };
  } finally {
    clearTimeout(timer);
  }
}

interface WarnLogger {
  warn(obj: object, msg: string): void;
}

/**
 * `shutdownTracing()` for the server/worker shutdown paths: logs lost spans, never throws.
 * Returns the outcome so the caller can `process.exit()` on "timeout" (see above).
 */
export async function flushTracing(
  log: WarnLogger,
  timeoutMs: number = TRACING_SHUTDOWN_TIMEOUT_MS,
): Promise<TracingShutdownOutcome> {
  const result = await shutdownTracing(timeoutMs);
  if (result.outcome === "timeout") {
    log.warn({ timeoutMs }, "Tracing flush timed out; buffered spans dropped");
  } else if (result.outcome === "error") {
    log.warn({ err: result.error }, "Tracing flush failed; buffered spans dropped");
  }
  return result.outcome;
}
