import { trace, isSpanContextValid } from "@opentelemetry/api";
import pino from "pino";
import { config } from "../config/env.ts";

export interface TraceLogFields {
  trace_id?: string;
  span_id?: string;
  trace_flags?: string;
}

/**
 * Log correlation (P6.3): ids of the active span, same keys as
 * @opentelemetry/instrumentation-pino (its own mixin is off: `disableLogCorrelation` in
 * src/instrumentation.ts). Own mixin instead of the instrumentation's: works without the
 * ESM patching of pino (testable, no silent loss if patching breaks) and needs only the API.
 * Without the SDK the API is a no-op → no active span → `{}`.
 * Keep the keys: the instrumentation's log sending (6B) strips exactly `trace_id` /
 * `span_id` / `trace_flags` from record attributes (it takes the context from
 * `context.active()`); renamed keys would be shipped again as plain attributes.
 * A span that has ended but is still the active context (e.g. pino-http logging on `close`)
 * keeps its ids, so such lines are still correlated.
 * Unsampled spans still have valid ids: `trace_id` is logged with `trace_flags` "00" (the
 * trace is not in Tempo, the id still correlates log lines). A field passed explicitly to a
 * log call wins over the mixin (pino merges the call's object after it).
 */
export function traceLogFields(): TraceLogFields {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext || !isSpanContextValid(spanContext)) return {};
  return {
    trace_id: spanContext.traceId,
    span_id: spanContext.spanId,
    trace_flags: spanContext.traceFlags.toString(16).padStart(2, "0"),
  };
}

/**
 * Secrets in request/response headers, censored in every line (exported for logger.test.ts).
 * Dot notation with a hyphen (`x-api-key`) is parsed by fast-redact (pino 10.4, proven by the
 * test). `x-canary-key`: the Envoy api-key for the `x-canary` route (deploy/k8s/gateway/
 * canary-security-policy.yaml); Envoy strips it (`sanitize`), this is the second line.
 */
export const LOG_REDACT = {
  paths: [
    "req.headers.authorization",
    "req.headers.cookie",
    "req.headers.x-api-key",
    "req.headers.x-canary-key",
    "res.headers.set-cookie",
  ],
  censor: "[REDACTED]",
} satisfies pino.redactOptions;

// `.env` is loaded by `node --env-file-if-exists=.env` (npm run dev); see src/config/env.ts.
export const logger = pino({
  level: config.log.level,
  base: {
    service: config.serviceName,
    environment: config.nodeEnv,
  },
  mixin: traceLogFields,
  redact: LOG_REDACT,
},
  // Same as pino's default (sync sonic-boom on fd 1), only the fd differs. stderr for the
  // MCP stdio server (P8.7), where stdout is the JSON-RPC channel.
  pino.destination({ dest: config.log.destination === "stderr" ? 2 : 1, sync: true }),
);
