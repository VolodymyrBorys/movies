import { logs, ProxyTracerProvider, trace } from "@opentelemetry/api";

// Flush + stop of the tracer provider registered by `src/instrumentation.ts` (P6.1) and,
// since 6B, of its logger provider (pino lines over OTLP when OTEL_LOGS_EXPORTER=otlp).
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
// The logger provider has the same problem (BatchLogRecordProcessor, unref'd timer): without
// shutdown() the last log lines — typically the shutdown's own — never reach the collector.
// Both providers shut down in parallel under one timeout. Lines logged after this call go to
// stdout only.
//
// LAB: simplified — the force-exit paths (process.exit(1) after the shutdown timeout) don't
// flush.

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

/** SDK providers registered globally; the API's no-op/proxy providers have no shutdown(). */
function registeredProviders(): Shutdownable[] {
  const tracerGlobal: unknown = trace.getTracerProvider();
  const tracerProvider =
    tracerGlobal instanceof ProxyTracerProvider ? tracerGlobal.getDelegate() : tracerGlobal;
  // Returns the registered provider itself, or a ProxyLoggerProvider (no shutdown) without one.
  const loggerProvider: unknown = logs.getLoggerProvider();
  return [tracerProvider, loggerProvider].filter(isShutdownable);
}

/**
 * Exports buffered spans and log records and stops both providers. Never throws; waits at
 * most `timeoutMs` (a hung collector must not eat the shutdown budget). Call it last in the
 * shutdown sequence so the spans and log lines of the shutdown itself are exported too.
 * "error" when either provider's shutdown fails.
 */
export async function shutdownTracing(
  timeoutMs: number = TRACING_SHUTDOWN_TIMEOUT_MS,
): Promise<TracingShutdownResult> {
  const providers = registeredProviders();

  if (providers.length === 0) return { outcome: "disabled" };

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
      Promise.all(providers.map((provider) => provider.shutdown())).then(
        (): TracingShutdownResult => ({ outcome: "ok" }),
      ),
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
 * `shutdownTracing()` for the server/worker shutdown paths: logs lost telemetry, never
 * throws (the warning itself reaches stdout only: the logger provider is already stopped).
 * Returns the outcome so the caller can `process.exit()` on "timeout" (see above).
 */
export async function flushTracing(
  log: WarnLogger,
  timeoutMs: number = TRACING_SHUTDOWN_TIMEOUT_MS,
): Promise<TracingShutdownOutcome> {
  const result = await shutdownTracing(timeoutMs);
  if (result.outcome === "timeout") {
    log.warn({ timeoutMs }, "Telemetry flush timed out; buffered spans/log records dropped");
  } else if (result.outcome === "error") {
    log.warn({ err: result.error }, "Telemetry flush failed; buffered spans/log records dropped");
  }
  return result.outcome;
}
