// P6.4 regression probe: span data safety + noise config of src/instrumentation.ts.
//
//   node scripts/probe-span-safety.ts        (exit 0 = all checks passed, 1 = a check failed)
//
// No network, no port, no real PG/Redis/Gemini/Qdrant: requests go through the real `app.ts`
// via `server.emit("request")` on an in-memory socket; pg connects to 127.0.0.1:1 and fails.
// Spans are collected from the console exporter (console.dir is replaced) and flushed by
// shutdownTracing().
//
// Why a script and not a Vitest test: the protection depends on the ESM loader hooks of
// instrumentation.ts patching express/router/pg. Under Vitest the modules are loaded by the
// Vitest runner, the hooks never see them and every check would pass vacuously. The script
// re-runs itself as a child process under `node --import ./src/instrumentation.ts`.
//
// It guards against upstream changes (layer name format, a new instrumentation of the same
// layers, defaults) that would bring the request body back into span events — the 6.4 leak.
// Details: docs/progress/tracing.md → 6.4.

import { spawnSync } from "node:child_process";
import { IncomingMessage, ServerResponse, createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

const CHILD_FLAG = "--child";
const SECRET = "hunter2";

interface ExportedSpan {
  traceId: string;
  name: string;
  attributes: Record<string, unknown>;
  status: unknown;
  events: unknown[];
}

function isExportedSpan(value: unknown): value is ExportedSpan {
  return (
    typeof value === "object" &&
    value !== null &&
    "traceId" in value &&
    "name" in value &&
    typeof value.name === "string" &&
    "attributes" in value &&
    "events" in value &&
    Array.isArray(value.events)
  );
}

/** Everything a span carries that could hold request data (resource excluded). */
function spanText(span: ExportedSpan): string {
  return JSON.stringify({
    name: span.name,
    attributes: span.attributes,
    status: span.status,
    events: span.events,
  });
}

function runParent(): number {
  const scriptPath = fileURLToPath(import.meta.url);
  const instrumentationPath = fileURLToPath(
    new URL("../src/instrumentation.ts", import.meta.url),
  );
  const result = spawnSync(
    process.execPath,
    ["--import", instrumentationPath, scriptPath, CHILD_FLAG],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        OTEL_TRACES_EXPORTER: "console",
        OTEL_METRICS_EXPORTER: "none",
        OTEL_LOGS_EXPORTER: "none",
        // Dummy config: env.ts is fail-fast; nothing listens on port 1.
        PG_DATABASE: "probe",
        PG_PRIMARY_HOST: "127.0.0.1",
        PG_PRIMARY_PORT: "1",
        REDIS_URL: "redis://127.0.0.1:1",
        LOG_LEVEL: "silent",
      },
    },
  );
  if (result.error) {
    console.error("probe: failed to start the child process", result.error);
    return 1;
  }
  return result.status ?? 1;
}

/** Sends one request through the server's "request" event; resolves with the status code. */
function emitRequest(server: Server, method: string, url: string, body?: string): Promise<number> {
  const socket = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  }) as unknown as Socket;

  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = url;
  req.httpVersion = "1.1";
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.headers = { host: "probe.local" };
  if (body !== undefined) {
    req.headers["content-type"] = "application/json";
    req.headers["content-length"] = String(Buffer.byteLength(body));
    req.push(body);
  }
  req.push(null);

  const res = new ServerResponse(req);
  res.assignSocket(socket);

  return new Promise((resolve) => {
    // The http server span ends on response "close", not "finish" (instrumentation-http):
    // close the in-memory socket once the response is written.
    res.on("finish", () => socket.destroy());
    res.on("close", () => resolve(res.statusCode));
    server.emit("request", req, res);
  });
}

async function runChild(): Promise<number> {
  const exported: unknown[] = [];
  console.dir = (item: unknown) => {
    exported.push(item);
  };

  const failures: string[] = [];
  const check = (ok: boolean, message: string) => {
    console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
    if (!ok) failures.push(message);
  };

  // After --import: instrumentation.ts is already loaded, so these imports get patched.
  const { app } = await import("../src/app.ts");
  const { shutdownTracing } = await import("../src/infrastructure/tracing.ts");
  const { tracer } = await import("../src/infrastructure/spans.ts");
  const pg = await import("pg");

  const server = createServer(app);

  const statuses = {
    healthz: await emitRequest(server, "GET", "/healthz"),
    metrics: await emitRequest(server, "GET", "/v1/metrics"),
    malformed: await emitRequest(server, "POST", "/v1/movies", `password=${SECRET}`),
    invalidQuery: await emitRequest(server, "GET", "/v1/movies?limit=abc"),
  };

  // pg requireParentSpan: one query outside any span, one inside a manual span.
  const pool = new pg.default.Pool({
    host: "127.0.0.1",
    port: 1,
    database: "probe",
    connectionTimeoutMillis: 500,
  });
  await pool.query("SELECT 1 AS outside_span").catch(() => undefined);
  await tracer.startActiveSpan("probe parent", async (span) => {
    await pool.query("SELECT 1 AS inside_span").catch(() => undefined);
    span.end();
  });
  await pool.end().catch(() => undefined);

  const shutdown = await shutdownTracing();
  check(shutdown.outcome === "ok", `SDK active and flushed (shutdownTracing: ${shutdown.outcome})`);
  // The console exporter writes after shutdown() has resolved (observed with sdk-trace 3.0):
  // wait until the collected count stops changing (bounded, 3 s).
  for (let waited = 0, last = -1; waited < 3_000 && exported.length !== last; waited += 100) {
    last = exported.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const spans = exported.filter(isExportedSpan);
  const texts = spans.map(spanText);
  const serverSpan = (method: string, path: string) =>
    spans.find(
      (s) =>
        s.attributes["http.request.method"] === method &&
        (s.attributes["url.path"] === path || s.attributes["http.target"] === path),
    );
  const traceOf = (traceId: string | undefined) =>
    traceId === undefined ? [] : spans.filter((s) => s.traceId === traceId);

  // Probes and scrapes: no spans at all (ignoreIncomingRequestHook). Not a text search for
  // the path: `router - /healthz` is the name of the health router's span in other traces.
  check(statuses.healthz === 200, `GET /healthz answered 200 (got ${statuses.healthz})`);
  check(serverSpan("GET", "/healthz") === undefined, "no server span for GET /healthz");
  check(statuses.metrics === 200, `GET /v1/metrics answered 200 (got ${statuses.metrics})`);
  check(serverSpan("GET", "/v1/metrics") === undefined, "no server span for GET /v1/metrics");
  // Exactly the traces expected: POST /v1/movies, GET /v1/movies, `probe parent`. Any other
  // root (a probe's handler spans, a parentless pg query) is a noise regression.
  const traceCount = new Set(spans.map((s) => s.traceId)).size;
  check(traceCount === 3, `exactly 3 traces (got ${traceCount})`);

  // Malformed JSON: traced, but the body (quoted by V8's SyntaxError) appears nowhere.
  const malformed = serverSpan("POST", "/v1/movies");
  check(statuses.malformed === 400, `malformed JSON answered 400 (got ${statuses.malformed})`);
  check(malformed !== undefined, "POST /v1/movies has a server span (the probe is not vacuous)");
  check(!texts.some((t) => t.includes(SECRET)), `request body ("${SECRET}") in no span`);
  check(
    traceOf(malformed?.traceId).every((s) => s.events.length === 0),
    "no span events (exception) in the malformed-JSON trace",
  );

  // Noise: no per-middleware spans; routing still traced.
  const listing = serverSpan("GET", "/v1/movies");
  check(listing !== undefined, "GET /v1/movies?limit=abc has a server span");
  const listingTrace = traceOf(listing?.traceId);
  check(
    !spans.some((s) => s.name.startsWith("middleware - ")),
    "no `middleware - *` spans (express ignoreLayers, instrumentation-router off)",
  );
  check(
    listingTrace.some((s) => s.name.startsWith("router - ") || s.name.startsWith("request handler")),
    "router / request-handler spans still present",
  );

  // pg requireParentSpan.
  const pgSpans = spans.filter((s) => s.name.startsWith("pg"));
  const parent = spans.find((s) => s.name === "probe parent");
  check(parent !== undefined, "manual parent span exported");
  check(
    pgSpans.length > 0 && pgSpans.every((s) => s.traceId === parent?.traceId),
    `pg spans only under a parent span (${pgSpans.length} pg spans)`,
  );

  if (failures.length > 0) {
    // Names and attribute keys only: enough to see what was exported, no values.
    console.log(`exported items: ${exported.length}, spans: ${spans.length}`);
    for (const s of spans) {
      console.log(`  ${s.traceId.slice(0, 8)} ${s.name} [${Object.keys(s.attributes).join(", ")}]`);
    }
  }

  console.log(
    failures.length === 0
      ? `probe-span-safety: all checks passed (${spans.length} spans)`
      : `probe-span-safety: ${failures.length} check(s) failed`,
  );
  return failures.length === 0 ? 0 : 1;
}

if (process.argv.includes(CHILD_FLAG)) {
  // Explicit exit: app modules (Redis client, pg pools, metrics timers) may keep handles open.
  process.exit(await runChild());
} else {
  process.exitCode = runParent();
}
