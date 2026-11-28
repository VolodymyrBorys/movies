import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import {
  envDetector,
  hostDetector,
  processDetector,
  type ResourceDetector,
} from "@opentelemetry/resources";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { register, supportsSyncHooks } from "import-in-the-middle/register-hooks.mjs";

// OpenTelemetry bootstrap (P6). Loaded before the app with `node --import`:
//
//   OTEL_TRACES_EXPORTER=console node --import ./src/instrumentation.ts src/server.ts
//
// Off unless OTEL_TRACES_EXPORTER is set: tests and normal runs never load the SDK.
// Exporter, endpoint, sampler etc. come from the standard OTEL_* env variables (NodeSDK
// reads them). Must not import app modules: everything imported here is loaded before the
// instrumentation hooks are in place and would stay unpatched.
//
// ESM: the app is ESM, so `require`-patching alone doesn't see `import pg from "pg"`; the
// import-in-the-middle loader hook wraps ESM imports for the instrumentations. Registered
// with the synchronous, in-thread `module.registerHooks()` (`module.register()`, which runs
// the loader on a separate thread, is deprecated in Node 26; supported from 26.0.0).
//
// Export: OTLP over HTTP/protobuf to the collector (`npm run dev:otel` / `worker:otel` set
// OTEL_TRACES_EXPORTER=otlp + OTEL_EXPORTER_OTLP_ENDPOINT); NodeSDK builds the exporter
// from env. Spans buffered in the batch processor are flushed by `shutdownTracing()`
// (src/infrastructure/tracing.ts) at the end of the server/worker shutdown.

// `process.command_args` (the full command line) would go out with every span batch: a
// secret passed as a CLI argument leaks into the tracing backend. `process.owner` is the OS
// user name. Same detector otherwise (pid, runtime, executable path, script path).
// LAB: simplified — production would also review host.name/host.id and the absolute paths
// (they contain the home directory here; in a container they are /app/...).
const processDetectorWithoutArgs: ResourceDetector = {
  detect(config) {
    const attributes = { ...processDetector.detect(config).attributes };
    delete attributes["process.command_args"];
    delete attributes["process.owner"];
    return { attributes };
  },
};

const exporter = process.env.OTEL_TRACES_EXPORTER;

if (exporter !== undefined && exporter !== "" && exporter !== "none") {
  if (!supportsSyncHooks()) {
    throw new Error(`OpenTelemetry: Node ${process.versions.node} lacks sync loader hooks`);
  }
  register();

  // NodeSDK defaults the metrics and logs exporters to OTLP as well. Metrics are scraped by
  // Prometheus (prom-client), and logs over OTLP are step 6B (instrumentation-pino would
  // otherwise ship every log line). Off unless explicitly enabled.
  process.env.OTEL_METRICS_EXPORTER ??= "none";
  process.env.OTEL_LOGS_EXPORTER ??= "none";
  const logSendingOff = process.env.OTEL_LOGS_EXPORTER === "none";

  const sdk = new NodeSDK({
    // OTEL_SERVICE_NAME wins if set; otherwise the same name as logs and metrics.
    serviceName: process.env.SERVICE_NAME ?? "movies-api",
    // Same as NodeSDK's default list (env, process, host), minus command_args / owner.
    // An explicit list makes NodeSDK ignore OTEL_NODE_RESOURCE_DETECTORS.
    resourceDetectors: [envDetector, processDetectorWithoutArgs, hostDetector],
    instrumentations: [
      getNodeAutoInstrumentations({
        // Noise: a span per file read / DNS lookup / socket.
        "@opentelemetry/instrumentation-fs": { enabled: false },
        "@opentelemetry/instrumentation-dns": { enabled: false },
        "@opentelemetry/instrumentation-net": { enabled: false },
        // Command name only: keys and values (cache payloads) stay out of spans.
        "@opentelemetry/instrumentation-redis": { dbStatementSerializer: (cmdName) => cmdName },
        // trace_id/span_id in log lines come from the app's own mixin (traceLogFields in
        // src/infrastructure/logger.ts, P6.3); the instrumentation's mixin (same keys) is off.
        // Without disableLogSending the instrumentation also tees every line into an OTel log
        // stream (parsed per line), pointless while no logs exporter is configured.
        "@opentelemetry/instrumentation-pino": {
          disableLogCorrelation: true,
          disableLogSending: logSendingOff,
        },
        // Default 60 s ends a still-running `<queue> process` span as ERROR "instrumentation
        // timeout". Must exceed the longest handler path: generationDeadlineMs 90 s +
        // RETRY_PUBLISH_TIMEOUT_MS 10 s + requeueDelayMs 5 s + DB writes. Literal on purpose:
        // this file loads first and must not import app modules (keep in sync by hand).
        "@opentelemetry/instrumentation-amqplib": { consumeTimeoutMs: 150_000 },
      }),
    ],
  });
  sdk.start();
}
