// P6.5 end-to-end trace check: one review request, two real processes, one trace.
//
//   npm run verify:trace                  sampled: one trace API → outbox → broker → worker
//   npm run verify:trace -- --unsampled   head sampling 0 %: no spans, trace_id still in logs
//
// Starts `src/server.ts` and `src/worker.ts` under `--import ./src/instrumentation.ts` with
// OTLP/HTTP JSON export into a receiver in this script, creates a movie, requests a review,
// waits until the worker has generated it (REVIEW_GENERATOR=gemini = Gemini stub, no Ollama, no billing), stops both
// processes with SIGTERM (spans are flushed by shutdownTracing) and checks spans + log lines.
// P12.5: the movie POST and the review POST need an admin session — created directly in the
// test database (no password, no login request); the API child allows this script's Origin.
//
// Writes to DISPOSABLE resources only — the same guards as the integration tests
// (src/test/integration-env.ts): PostgreSQL database `*_test` (default movies_test, migrated),
// Redis db 15, RabbitMQ vhost `movies_test`. Needs RABBITMQ_URL and free local ports
// 3100 (API), 3102 (worker /metrics), 4319 (OTLP receiver). Leaves one movie + review job
// in the test database (plus one admin user + session).
//
// Why not a Vitest test with the in-memory exporter: the chain depends on auto-instrumentation
// (http server span, amqplib header inject/extract), which the loader hooks don't apply under
// Vitest. Details: docs/progress/tracing.md → 6.5.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { applyIntegrationEnv } from "../src/test/integration-env.ts";

const API_PORT = 3100;
const WORKER_METRICS_PORT = 3102;
const OTLP_PORT = 4319;
const API = `http://127.0.0.1:${API_PORT}`;
const UNSAMPLED = process.argv.includes("--unsampled");

// ---------- OTLP/HTTP JSON receiver ----------

interface ReceivedSpan {
  service: string;
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: number;
  links: { traceId: string; spanId: string }[];
}

type Json = Record<string, unknown>;

const asArray = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter((v): v is Json => typeof v === "object" && v !== null) : [];
const asString = (value: unknown): string => (typeof value === "string" ? value : "");

/** OTLP JSON (ids hex-encoded, otlp-transformer JSON_ENCODER) → flat spans. */
function parseExport(body: unknown): ReceivedSpan[] {
  const spans: ReceivedSpan[] = [];
  const root = typeof body === "object" && body !== null ? (body as Json) : {};
  for (const resourceSpans of asArray(root.resourceSpans)) {
    const resource = (resourceSpans.resource ?? {}) as Json;
    const serviceAttr = asArray(resource.attributes).find((a) => a.key === "service.name");
    const service = asString((serviceAttr?.value as Json | undefined)?.stringValue);
    for (const scopeSpans of asArray(resourceSpans.scopeSpans)) {
      for (const span of asArray(scopeSpans.spans)) {
        spans.push({
          service,
          traceId: asString(span.traceId),
          spanId: asString(span.spanId),
          parentSpanId: asString(span.parentSpanId),
          name: asString(span.name),
          kind: typeof span.kind === "number" ? span.kind : 0,
          links: asArray(span.links).map((l) => ({
            traceId: asString(l.traceId),
            spanId: asString(l.spanId),
          })),
        });
      }
    }
  }
  return spans;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks);
  return req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
}

const received: ReceivedSpan[] = [];
let receiverErrors = 0;

const receiver = createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/traces") {
    res.writeHead(404).end();
    return;
  }
  readBody(req)
    .then((body) => {
      received.push(...parseExport(JSON.parse(body.toString("utf8"))));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    })
    .catch((error: unknown) => {
      receiverErrors += 1;
      console.error("receiver: unparsable export", error);
      res.writeHead(400).end();
    });
});

// ---------- child processes ----------

type LogLine = Record<string, unknown>;

interface Child {
  name: string;
  process: ChildProcess;
  logs: LogLine[];
  exited: Promise<number | null>;
}

function startChild(name: string, entry: string, env: NodeJS.ProcessEnv): Child {
  const child = spawn(process.execPath, ["--import", "./src/instrumentation.ts", entry], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: LogLine[] = [];
  let pending = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      try {
        logs.push(JSON.parse(line) as LogLine);
      } catch {
        if (line.trim() !== "") console.log(`[${name}] ${line}`);
      }
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => process.stderr.write(`[${name}] ${chunk}`));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { name, process: child, logs, exited };
}

async function stopChild(child: Child): Promise<number | null> {
  if (child.process.exitCode !== null) return child.process.exitCode;
  child.process.kill("SIGTERM");
  const result = await Promise.race([child.exited, sleep(20_000).then(() => "timeout" as const)]);
  if (result === "timeout") {
    child.process.kill("SIGKILL");
    throw new Error(`${child.name} did not exit within 20 s after SIGTERM`);
  }
  return result;
}

async function waitFor<T>(
  what: string,
  timeoutMs: number,
  children: Child[],
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dead = children.find((c) => c.process.exitCode !== null);
    if (dead) throw new Error(`${dead.name} exited (code ${dead.process.exitCode}) while waiting for ${what}`);
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    await sleep(250);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

// ---------- scenario ----------

function childEnv(): NodeJS.ProcessEnv {
  applyIntegrationEnv(); // *_test database, Redis db 15, vhost movies_test (throws otherwise)
  if (process.env.RABBITMQ_URL === undefined) {
    throw new Error("RABBITMQ_URL is not set: the worker needs the broker");
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LOG_LEVEL: "info",
    PORT: String(API_PORT),
    AUTH_ALLOWED_ORIGINS: API,
    WORKER_METRICS_PORT: String(WORKER_METRICS_PORT),
    REVIEW_GENERATOR: "gemini",
    OTEL_TRACES_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${OTLP_PORT}`,
    OTEL_EXPORTER_OTLP_COMPRESSION: "none",
    OTEL_BSP_SCHEDULE_DELAY: "500",
  };
  // Per-process names come from SERVICE_NAME (resource + logs); a global override would merge them.
  delete env.OTEL_SERVICE_NAME;
  delete env.OTEL_TRACES_SAMPLER;
  delete env.OTEL_TRACES_SAMPLER_ARG;
  if (UNSAMPLED) {
    env.OTEL_TRACES_SAMPLER = "parentbased_traceidratio";
    env.OTEL_TRACES_SAMPLER_ARG = "0";
  }
  return env;
}

interface Scenario {
  requestId: string;
  jobId: string;
  api: Child;
  worker: Child;
}

/** P12.5: headers of a fresh admin session in the test DB (the API checks it like any other). */
async function adminSessionHeaders(): Promise<Record<string, string>> {
  // Imported only now: postgres.ts validates the env, which applyIntegrationEnv() has set.
  const { PG } = await import("../src/infrastructure/postgres.ts");
  const { createTestSession } = await import("../src/test/integration-auth.ts");
  await PG.start();
  try {
    return { Cookie: `__Host-sid=${await createTestSession("admin")}`, Origin: API };
  } finally {
    await PG.closeConnection();
  }
}

async function runScenario(env: NodeJS.ProcessEnv, children: Child[]): Promise<Scenario> {
  const auth = await adminSessionHeaders();
  const api = startChild("api", "src/server.ts", { ...env, SERVICE_NAME: "movies-api" });
  children.push(api);
  await waitFor("API /readyz", 30_000, children, async () => {
    const res = await fetch(`${API}/readyz`);
    return res.status === 200 ? true : undefined;
  });

  const created = await fetch(`${API}/v1/movies`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify({
      title: `trace e2e ${randomUUID()}`,
      releaseYear: 2000,
      durationMinutes: 90,
    }),
  });
  if (created.status !== 201) throw new Error(`POST /v1/movies → ${created.status}`);
  const movieId = ((await created.json()) as { data: { id: string } }).data.id;

  const review = await fetch(`${API}/v1/movies/${movieId}/review`, { method: "POST", headers: auth });
  if (review.status !== 202) throw new Error(`POST /v1/movies/:id/review → ${review.status}`);
  const requestId = review.headers.get("x-request-id") ?? "";
  const jobId = ((await review.json()) as { data: { id: string } }).data.id;

  const worker = startChild("worker", "src/worker.ts", { ...env, SERVICE_NAME: "movies-worker" });
  children.push(worker);
  await waitFor("review job succeeded", 45_000, children, async () => {
    const res = await fetch(`${API}/v1/review-jobs/${jobId}`);
    const body = (await res.json()) as { data: { status: string } };
    if (body.data.status === "failed") throw new Error("review job failed");
    return body.data.status === "succeeded" ? true : undefined;
  });

  return { requestId, jobId, api, worker };
}

// ---------- checks ----------

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${message}`);
  if (!ok) failures.push(message);
}

function verify(s: Scenario): void {
  const apiLine = s.api.logs.find(
    (l) => l.requestId === s.requestId && l.msg === "request completed",
  );
  const traceId = asString(apiLine?.trace_id);
  check(/^[0-9a-f]{32}$/.test(traceId), `API "request completed" line for x-request-id has trace_id (${traceId || "none"})`);

  const workerLines = s.worker.logs.filter((l) => l.trace_id === traceId && traceId !== "");
  const generated = workerLines.find((l) => l.jobId === s.jobId && l.msg === "Review generated");
  check(generated !== undefined, `worker "Review generated" line for the job carries the same trace_id`);
  check(workerLines.every((l) => l.requestId === undefined), "worker lines carry no requestId (trace_id is the join key)");

  const expectedFlags = UNSAMPLED ? "00" : "01";
  check(
    apiLine?.trace_flags === expectedFlags && generated?.trace_flags === expectedFlags,
    `trace_flags "${expectedFlags}" in API and worker lines (got ${String(apiLine?.trace_flags)} / ${String(generated?.trace_flags)})`,
  );

  check(receiverErrors === 0, `OTLP receiver parsed every export (${receiverErrors} errors)`);
  const inTrace = received.filter((sp) => sp.traceId === traceId);

  if (UNSAMPLED) {
    check(inTrace.length === 0, `no spans exported for the unsampled trace (got ${inTrace.length})`);
    return;
  }

  const ids = new Set(inTrace.map((sp) => sp.spanId));
  const roots = inTrace.filter((sp) => sp.parentSpanId === "");
  const root = roots[0];
  check(
    roots.length === 1 && root?.service === "movies-api" && root.kind === 2 && root.name.startsWith("POST"),
    `exactly one root: API server span POST (roots: ${roots.map((r) => `${r.service}:${r.name}`).join(", ") || "none"})`,
  );
  const orphans = inTrace.filter((sp) => sp.parentSpanId !== "" && !ids.has(sp.parentSpanId));
  check(orphans.length === 0, `no broken parent links in the trace (${orphans.length} orphans)`);

  const worker = inTrace.filter((sp) => sp.service === "movies-worker");
  const has = (pred: (sp: ReceivedSpan) => boolean, label: string) =>
    check(worker.some(pred), `worker span in the trace: ${label}`);
  has((sp) => sp.name.startsWith("publish "), "amqplib publish (relay)");
  has((sp) => sp.name.endsWith(" process"), "amqplib process (consumer)");
  has((sp) => sp.name === "review delivery", "review delivery");
  has((sp) => sp.name === "review claim", "review claim");
  has((sp) => sp.name === "review generate", "review generate");

  const batch = received.find(
    (sp) => sp.name === "outbox relay batch" && sp.links.some((l) => l.traceId === traceId),
  );
  check(
    batch !== undefined && batch.parentSpanId === "" && batch.traceId !== traceId,
    "`outbox relay batch` is its own root with a link to the trace",
  );
}

function dumpOnFailure(s: Scenario | undefined): void {
  if (failures.length === 0) return;
  console.log(`received spans: ${received.length}`);
  for (const sp of received) {
    console.log(`  ${sp.traceId.slice(0, 8)} ${sp.parentSpanId === "" ? "root" : "    "} ${sp.service} ${sp.name}`);
  }
  if (s) {
    const msgs = (c: Child) => c.logs.map((l) => `${asString(l.msg)} [${asString(l.trace_id).slice(0, 8)}]`);
    console.log(`api log messages: ${msgs(s.api).join(" | ")}`);
    console.log(`worker log messages: ${msgs(s.worker).join(" | ")}`);
  }
}

// ---------- main ----------

async function main(): Promise<number> {
  const env = childEnv();
  await new Promise<void>((resolve, reject) => {
    receiver.once("error", reject);
    receiver.listen(OTLP_PORT, "127.0.0.1", () => resolve());
  });

  const children: Child[] = [];
  let scenario: Scenario | undefined;
  try {
    scenario = await runScenario(env, children);
  } catch (error) {
    check(false, `scenario: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    // Worker first: its spans end the trace; the API serves nothing more.
    for (const child of [...children].reverse()) {
      try {
        const code = await stopChild(child);
        check(code === 0, `${child.name} exited cleanly after SIGTERM (code ${code})`);
      } catch (error) {
        check(false, error instanceof Error ? error.message : String(error));
      }
    }
    receiver.close();
  }

  if (scenario) verify(scenario);
  dumpOnFailure(scenario);
  console.log(
    failures.length === 0
      ? `verify-trace-e2e (${UNSAMPLED ? "unsampled" : "sampled"}): all checks passed`
      : `verify-trace-e2e: ${failures.length} check(s) failed`,
  );
  return failures.length === 0 ? 0 : 1;
}

process.exitCode = await main();
