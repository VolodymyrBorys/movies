import type { IncomingMessage } from "node:http";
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

// Scrapes and probes (P6.4): API `/v1/metrics`, worker `/metrics` (own node:http server),
// `/healthz`, `/readyz`. Every 5–15 s each, no value as traces (metrics count them). Ignored
// requests run with tracing suppressed, so the /readyz PG/Redis pings vanish too.
// LAB: simplified — a slow /readyz is no longer visible in traces, only in metrics/logs.
const UNTRACED_PATHS: ReadonlySet<string> = new Set([
  "/v1/metrics",
  "/metrics",
  "/healthz",
  "/readyz",
]);

/** `ignoreIncomingRequestHook` of instrumentation-http: path only, query string ignored. */
export function isUntracedRequest(request: Pick<IncomingMessage, "url">): boolean {
  const path = (request.url ?? "").split("?", 1)[0] ?? "";
  return UNTRACED_PATHS.has(path);
}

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
        "@opentelemetry/instrumentation-http": { ignoreIncomingRequestHook: isUntracedRequest },
        // A span per middleware (helmet, pino-http, json parser, metrics) is noise; router and
        // request-handler spans stay (error handlers, arity 4, are never wrapped). Also keeps the json parser's
        // SyntaxError out of span events: V8's message can quote the request body
        // (`"password=…" is not valid JSON`). Regex on the layer name (`middleware - <name>`)
        // instead of `ignoreLayersType`: its enum lives in a transitive package.
        "@opentelemetry/instrumentation-express": { ignoreLayers: [/^middleware - /] },
        // Express 5 is built on the `router` package; instrumentation-router traces the same
        // layers again (as `middleware - patched`, the express-wrapped handle) and records the
        // json parser's SyntaxError itself — found by the 6.4 offline probe. Express spans
        // cover routing.
        "@opentelemetry/instrumentation-router": { enabled: false },
        // requireParentSpan: no root trace per poll (relay claim, cache-invalidation worker,
        // outbox backlog sampler every 10 s, startup pings; node-redis `connect` is not
        // covered: one `redis-connect` root trace per process start). Queries inside a
        // request / a manual span are traced as before. LAB: simplified — the cache-invalidation worker
        // has no manual spans, so its DB/Redis work is no longer traced at all (metrics
        // `outbox_*` cover it); the relay claim runs before the backdated batch span starts,
        // so its pg span is gone too (its time is inside the batch span).
        // enhancedDatabaseReporting false (the default, pinned): db.query.text is the
        // parameterized SQL, bound values (titles, review text, last_error) stay out of the
        // attributes. LAB: simplified — the span status message is the raw PG error text,
        // which can quote an input value (`invalid input syntax for type uuid: "…"`); Zod
        // validates input before SQL, so this is accepted (docs/progress/tracing.md → 6.4).
        // Regression probe for this config: scripts/probe-span-safety.ts.
        "@opentelemetry/instrumentation-pg": {
          requireParentSpan: true,
          enhancedDatabaseReporting: false,
        },
        // Command name only: keys and values (cache payloads) stay out of spans.
        "@opentelemetry/instrumentation-redis": {
          dbStatementSerializer: (cmdName) => cmdName,
          requireParentSpan: true,
        },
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
        // RETRY_PUBLISH_TIMEOUT_MS 10 s + requeueDelayMs 5 s + DB writes; document ingestion
        // (P7.4): deadlineMs 120 s + 10 s + 5 s + DB writes. Literal on purpose:
        // this file loads first and must not import app modules (keep in sync by hand).
        "@opentelemetry/instrumentation-amqplib": { consumeTimeoutMs: 150_000 },
      }),
    ],
  });
  sdk.start();
}
