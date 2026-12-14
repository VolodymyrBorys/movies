// B7 live board fan-out drill (2026-12-14; mechanism: docs/progress/ui.md → "Live board").
//
// Opens CONNECTIONS SSE streams on GET /v1/board-events (one session, like many tabs of one
// user), then PATCHes one movie WRITES times and measures, per (write, stream), the time from
// the PATCH request start to the arrival of the movie's `upsert` event with the new version.
//
//   export AUTH_EMAIL=admin@example.io; read -rs "AUTH_PASSWORD?Password: "; export AUTH_PASSWORD; echo
//   node scripts/board-fanout-drill.ts                                         # host API :3000
//   CONNECTIONS=500 BASE_URL=https://127.0.0.1:8443 INSECURE_TLS=1 node scripts/board-fanout-drill.ts   # kind
//
// Run from the repo root (summary → docs/perf/runs/<ts>-board-fanout[-label].json).
//
// Env: BASE_URL (http://127.0.0.1:3000), CONNECTIONS (200), WRITES (20), WRITE_INTERVAL_MS
// (3000; > the 1 s outbox poll, so two writes never share one snapshot), DELIVERY_TIMEOUT_MS
// (10000), MOVIE_ID (default: first movie of GET /v1/movies), OPEN_BATCH (50) + OPEN_PAUSE_MS
// (200) — streams are opened in batches, SETTLE_MS (2000) after the last one, INSECURE_TLS=1
// (kind's local CA; lab only), AUTH_ORIGIN (default: BASE_URL's origin), RUN_LABEL.
//
// Hypothesis (B7): delivery p95 ≤ 1.5 s, dominated by the 1 s outbox poll; 0 missing; resets
// only on purpose (Redis restart). Per-process cap: 200 streams → on the host with one API,
// CONNECTIONS > 200 are refused with 503 BOARD_STREAM_BUSY (reported, not retried).
//
// Side effects: WRITES PATCHes of one movie with its CURRENT status (version +WRITES, nothing
// visible changes, rank unchanged), each with If-Match; one login + logout; CONNECTIONS long
// requests against the API (and Envoy in kind). Nothing else is written.
//
// The latency is measured from the PATCH request start (the event can arrive before the PATCH
// response): it includes the PATCH itself (reported separately as patchMs). Clock: this
// process's monotonic clock only — no cross-host skew.
// LAB: simplified — all streams run in one Node process: at high CONNECTIONS the client's own
// event loop adds to the measured latency (watch `clientLoopLagMaxMs` in the summary).

import http from "node:http";
import https from "node:https";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

// --- config ---------------------------------------------------------------------------------

function intEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer ≥ ${min}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

const BASE_URL = new URL(process.env["BASE_URL"] ?? "http://127.0.0.1:3000");
const CONNECTIONS = intEnv("CONNECTIONS", 200, 1);
const WRITES = intEnv("WRITES", 20, 1);
const WRITE_INTERVAL_MS = intEnv("WRITE_INTERVAL_MS", 3_000, 0);
const DELIVERY_TIMEOUT_MS = intEnv("DELIVERY_TIMEOUT_MS", 10_000, 1_000);
const OPEN_BATCH = intEnv("OPEN_BATCH", 50, 1);
const OPEN_PAUSE_MS = intEnv("OPEN_PAUSE_MS", 200, 0);
const SETTLE_MS = intEnv("SETTLE_MS", 2_000, 0);
const INSECURE_TLS = process.env["INSECURE_TLS"] === "1";
const ORIGIN = process.env["AUTH_ORIGIN"] ?? BASE_URL.origin;
const RUN_LABEL = process.env["RUN_LABEL"] ?? "";
const MOVIE_ID_ENV = process.env["MOVIE_ID"];
const HYPOTHESIS_P95_MS = 1_500;

const isHttps = BASE_URL.protocol === "https:";
// One agent for everything: unlimited sockets (each SSE stream holds one for its lifetime).
const agent = isHttps
  ? new https.Agent({ keepAlive: true, maxSockets: Infinity, rejectUnauthorized: !INSECURE_TLS })
  : new http.Agent({ keepAlive: true, maxSockets: Infinity });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// --- HTTP helpers ---------------------------------------------------------------------------

interface JsonResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

function requestJson(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<JsonResponse> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = (isHttps ? https : http).request(
      new URL(path, BASE_URL),
      {
        method,
        agent,
        headers: {
          Accept: "application/json",
          ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        timeout: 15_000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => {
          let parsed: unknown = null;
          if (text !== "") {
            try {
              parsed = JSON.parse(text) as unknown;
            } catch {
              parsed = text;
            }
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${method} ${path}: timeout`)));
    req.on("error", reject);
    req.end(payload);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(body: unknown): string {
  if (isRecord(body) && isRecord(body["error"]) && typeof body["error"]["code"] === "string") {
    return body["error"]["code"];
  }
  return "unknown";
}

// --- session --------------------------------------------------------------------------------

async function login(): Promise<string> {
  const email = process.env["AUTH_EMAIL"];
  const password = process.env["AUTH_PASSWORD"];
  if (!email || !password) {
    throw new Error("set AUTH_EMAIL and export AUTH_PASSWORD (admin: the drill PATCHes a movie)");
  }
  const res = await requestJson("POST", "/v1/auth/login", { Origin: ORIGIN }, { email, password });
  if (res.status !== 200) {
    throw new Error(`login → HTTP ${res.status} ${errorCode(res.body)} (credentials, 429, or Origin ${ORIGIN})`);
  }
  const cookies = res.headers["set-cookie"] ?? [];
  for (const cookie of cookies) {
    const match = /^__Host-sid=([^;]+)/.exec(cookie);
    if (match?.[1]) return match[1];
  }
  throw new Error("login: no __Host-sid cookie in the response");
}

// --- movie under test -----------------------------------------------------------------------

interface MovieState {
  id: string;
  status: string;
  version: number;
}

async function readMovie(id: string, auth: Record<string, string>): Promise<MovieState> {
  const res = await requestJson("GET", `/v1/movies/${encodeURIComponent(id)}`, auth);
  const data = isRecord(res.body) ? res.body["data"] : undefined;
  if (res.status !== 200 || !isRecord(data)) throw new Error(`GET movie ${id} → HTTP ${res.status}`);
  const { status, version } = data;
  if (typeof status !== "string" || typeof version !== "number") throw new Error("movie: unexpected body");
  return { id, status, version };
}

async function pickMovieId(auth: Record<string, string>): Promise<string> {
  if (MOVIE_ID_ENV) return MOVIE_ID_ENV;
  const res = await requestJson("GET", "/v1/movies?limit=1", auth);
  const first = isRecord(res.body) && Array.isArray(res.body["data"]) ? (res.body["data"][0] as unknown) : null;
  if (res.status !== 200 || !isRecord(first) || typeof first["id"] !== "string") {
    throw new Error(`GET /v1/movies?limit=1 → HTTP ${res.status}: no movie to write`);
  }
  return first["id"];
}

// --- SSE streams ----------------------------------------------------------------------------

interface BoardUpsert {
  id: string;
  version: number;
}

type DeliveryListener = (stream: number, event: BoardUpsert, at: number) => void;

class BoardStream {
  lastId: string | null = null;
  ready = false; // saw `ready` at least once
  open = false; // a 200 stream is open right now
  refused: string | null = null; // initial open refused (busy / unavailable / HTTP status)
  reconnects = 0;
  refusedReconnects = 0;
  errors = 0;
  events = 0;
  readonly resets = new Map<string, number>();
  private req: http.ClientRequest | null = null;
  private stopped = false;

  readonly index: number;
  private readonly auth: Record<string, string>;
  private readonly onUpsert: DeliveryListener;

  constructor(index: number, auth: Record<string, string>, onUpsert: DeliveryListener) {
    this.index = index;
    this.auth = auth;
    this.onUpsert = onUpsert;
  }

  /** Resolves when the first response is known (stream open or refused). */
  start(): Promise<void> {
    return new Promise((resolve) => this.connect(resolve));
  }

  stop(): void {
    this.stopped = true;
    this.req?.destroy();
  }

  private connect(onFirstResponse?: () => void): void {
    if (this.stopped) return;
    const headers: Record<string, string> = { ...this.auth, Accept: "text/event-stream" };
    if (this.lastId !== null) headers["Last-Event-ID"] = this.lastId;

    let settled = false;
    const settle = () => {
      if (!settled) {
        settled = true;
        onFirstResponse?.();
      }
    };

    const req = (isHttps ? https : http).request(
      new URL("/v1/board-events", BASE_URL),
      { method: "GET", agent, headers },
      (res) => {
        if (res.statusCode !== 200) {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (text += chunk));
          res.on("end", () => {
            let code = `HTTP ${res.statusCode ?? 0}`;
            try {
              code = errorCode(JSON.parse(text) as unknown);
            } catch {
              // keep the status
            }
            if (onFirstResponse) {
              this.refused = code; // initial open: report, don't retry
            } else {
              this.refusedReconnects += 1;
              const retryAfter = Number(res.headers["retry-after"] ?? 5);
              setTimeout(() => this.connect(), (Number.isFinite(retryAfter) ? retryAfter : 5) * 1_000);
            }
            settle();
          });
          return;
        }

        this.open = true;
        settle();
        res.setEncoding("utf8");
        let buffer = "";
        res.on("data", (chunk: string) => {
          buffer += chunk.replace(/\r\n?/g, "\n");
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            this.handleFrame(buffer.slice(0, boundary));
            buffer = buffer.slice(boundary + 2);
            boundary = buffer.indexOf("\n\n");
          }
        });
        res.on("close", () => {
          this.open = false;
          if (this.stopped) return;
          // Server-side close (lifetime 120 s ±10 %, reset, shutdown): resume at once, like the UI.
          this.reconnects += 1;
          setTimeout(() => this.connect(), 0);
        });
      },
    );
    req.on("error", () => {
      if (this.stopped) return;
      this.errors += 1;
      this.open = false;
      if (onFirstResponse && !settled) {
        this.refused = "connect_error";
        settle();
        return;
      }
      setTimeout(() => this.connect(), 1_000);
    });
    this.req = req;
    req.end();
  }

  private handleFrame(frame: string): void {
    let event = "message";
    let id: string | null = null;
    const data: string[] = [];
    for (const line of frame.split("\n")) {
      if (line === "" || line.startsWith(":")) continue; // heartbeat / comment
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") event = value;
      else if (field === "id") id = value;
      else if (field === "data") data.push(value);
    }
    if (id !== null) this.lastId = id;

    switch (event) {
      case "ready":
        this.ready = true;
        return;
      case "reset": {
        let reason = "unknown";
        try {
          const parsed = JSON.parse(data.join("\n")) as unknown;
          if (isRecord(parsed) && typeof parsed["reason"] === "string") reason = parsed["reason"];
        } catch {
          // keep unknown
        }
        this.resets.set(reason, (this.resets.get(reason) ?? 0) + 1);
        this.lastId = null; // reload semantics: reconnect without Last-Event-ID (as the UI does)
        return;
      }
      case "upsert": {
        this.events += 1;
        const at = performance.now();
        try {
          const parsed = JSON.parse(data.join("\n")) as unknown;
          if (isRecord(parsed) && typeof parsed["id"] === "string" && typeof parsed["version"] === "number") {
            this.onUpsert(this.index, { id: parsed["id"], version: parsed["version"] }, at);
          }
        } catch {
          // malformed frame: counted in events, not matched
        }
        return;
      }
      default:
        if (event === "removed") this.events += 1;
    }
  }
}

// --- measurement ----------------------------------------------------------------------------

interface WriteRecord {
  n: number;
  expectedVersion: number;
  startedAt: number;
  patchMs: number | null;
  patchStatus: number | null;
  expected: Set<number>; // streams that were ready when the write started
  delivered: Map<number, number>; // stream → latency ms (from the PATCH request start)
  duplicates: number;
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))] ?? null;
}

const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

function stats(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted.at(-1) ?? null),
  };
}

// --- main -----------------------------------------------------------------------------------

async function main(): Promise<void> {
  const startedIso = new Date().toISOString();
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();

  const token = await login();
  const auth = { Cookie: `__Host-sid=${token}`, Origin: ORIGIN };
  const streams: BoardStream[] = [];

  let stopping = false;
  const cleanup = async () => {
    for (const stream of streams) stream.stop();
    await requestJson("POST", "/v1/auth/logout", auth).catch(() => undefined);
    agent.destroy();
  };
  process.once("SIGINT", () => {
    if (stopping) return;
    stopping = true;
    console.error("\nSIGINT: closing streams, logging out");
    void cleanup().finally(() => process.exit(130));
  });

  const movieId = await pickMovieId(auth);
  let movie = await readMovie(movieId, auth);
  console.log(`base ${BASE_URL.origin} · movie ${movie.id} (status ${movie.status}, version ${movie.version})`);

  const writes: WriteRecord[] = [];
  const pendingByVersion = new Map<number, WriteRecord>();
  const onUpsert: DeliveryListener = (stream, event, at) => {
    if (event.id !== movie.id) return;
    // A snapshot carries the version as of the handler's read: it satisfies every write ≤ it.
    for (const write of pendingByVersion.values()) {
      if (event.version < write.expectedVersion) continue;
      if (write.delivered.has(stream)) {
        if (event.version === write.expectedVersion) write.duplicates += 1;
        continue;
      }
      write.delivered.set(stream, at - write.startedAt);
    }
  };

  // Open streams in batches (a burst of 500 TLS handshakes measures the handshake, not fan-out).
  for (let i = 0; i < CONNECTIONS; i += OPEN_BATCH) {
    const batch: Promise<void>[] = [];
    for (let j = i; j < Math.min(CONNECTIONS, i + OPEN_BATCH); j++) {
      const stream = new BoardStream(j, auth, onUpsert);
      streams.push(stream);
      batch.push(stream.start());
    }
    await Promise.all(batch);
    if (OPEN_PAUSE_MS > 0) await sleep(OPEN_PAUSE_MS);
  }
  await sleep(SETTLE_MS);

  const refused = new Map<string, number>();
  for (const stream of streams) {
    if (stream.refused !== null) refused.set(stream.refused, (refused.get(stream.refused) ?? 0) + 1);
  }
  const readyCount = streams.filter((s) => s.ready).length;
  console.log(
    `streams: ${CONNECTIONS} requested, ${readyCount} ready, refused ${JSON.stringify(Object.fromEntries(refused))}`,
  );
  if (readyCount === 0) throw new Error("no stream became ready — nothing to measure");

  for (let n = 1; n <= WRITES && !stopping; n++) {
    const record: WriteRecord = {
      n,
      expectedVersion: movie.version + 1,
      startedAt: performance.now(),
      patchMs: null,
      patchStatus: null,
      expected: new Set(streams.filter((s) => s.ready && s.refused === null).map((s) => s.index)),
      delivered: new Map(),
      duplicates: 0,
    };
    writes.push(record);
    pendingByVersion.set(record.expectedVersion, record);

    const res = await requestJson(
      "PATCH",
      `/v1/movies/${encodeURIComponent(movie.id)}`,
      { ...auth, "If-Match": `"${movie.version}"` },
      { status: movie.status },
    );
    record.patchMs = performance.now() - record.startedAt;
    record.patchStatus = res.status;
    const data = isRecord(res.body) ? res.body["data"] : undefined;
    if (res.status === 200 && isRecord(data) && typeof data["version"] === "number") {
      movie = { ...movie, version: data["version"] };
      if (data["version"] !== record.expectedVersion) {
        console.warn(`write ${n}: version ${data["version"]}, expected ${record.expectedVersion}`);
      }
    } else {
      // 412 = someone else wrote the movie meanwhile; re-read and go on (this write is not measured).
      console.warn(`write ${n}: PATCH → HTTP ${res.status} ${errorCode(res.body)}; re-reading the movie`);
      pendingByVersion.delete(record.expectedVersion);
      movie = await readMovie(movie.id, auth);
      continue;
    }

    const waitUntil = record.startedAt + DELIVERY_TIMEOUT_MS;
    while (performance.now() < waitUntil && record.delivered.size < record.expected.size && !stopping) {
      await sleep(50);
    }
    const got = stats([...record.delivered.values()]);
    console.log(
      `write ${String(n).padStart(3)}: PATCH ${res.status} ${Math.round(record.patchMs)} ms · delivered ` +
        `${record.delivered.size}/${record.expected.size} · p50 ${got.p50} p95 ${got.p95} max ${got.max} ms`,
    );
    const rest = record.startedAt + WRITE_INTERVAL_MS - performance.now();
    if (rest > 0 && n < WRITES) await sleep(rest);
  }

  // Late arrivals of the last writes.
  await sleep(Math.min(2_000, DELIVERY_TIMEOUT_MS));
  loopDelay.disable();

  const measured = writes.filter((w) => w.patchStatus === 200);
  const latencies: number[] = [];
  let expectedPairs = 0;
  let lateOrMissing = 0;
  let duplicates = 0;
  for (const write of measured) {
    expectedPairs += write.expected.size;
    duplicates += write.duplicates;
    for (const stream of write.expected) {
      const latency = write.delivered.get(stream);
      if (latency === undefined || latency > DELIVERY_TIMEOUT_MS) lateOrMissing += 1;
      else latencies.push(latency);
    }
  }
  const resets: Record<string, number> = {};
  for (const stream of streams) {
    for (const [reason, count] of stream.resets) resets[reason] = (resets[reason] ?? 0) + count;
  }
  const delivery = stats(latencies);
  const patch = stats(measured.map((w) => w.patchMs ?? 0));

  const summary = {
    drill: "board-fanout (B7)",
    startedAt: startedIso,
    endedAt: new Date().toISOString(),
    config: {
      baseUrl: BASE_URL.origin,
      connections: CONNECTIONS,
      writes: WRITES,
      writeIntervalMs: WRITE_INTERVAL_MS,
      deliveryTimeoutMs: DELIVERY_TIMEOUT_MS,
      openBatch: OPEN_BATCH,
      runLabel: RUN_LABEL,
    },
    movieId: movie.id,
    streams: {
      ready: readyCount,
      refused: Object.fromEntries(refused),
      reconnects: streams.reduce((sum, s) => sum + s.reconnects, 0),
      refusedReconnects: streams.reduce((sum, s) => sum + s.refusedReconnects, 0),
      errors: streams.reduce((sum, s) => sum + s.errors, 0),
      resets,
      eventsReceived: streams.reduce((sum, s) => sum + s.events, 0),
    },
    writes: { attempted: writes.length, measured: measured.length },
    deliveryMsFromPatchStart: delivery,
    patchMs: patch,
    pairs: { expected: expectedPairs, delivered: latencies.length, lateOrMissing, duplicates },
    perWrite: measured.map((w) => ({
      n: w.n,
      version: w.expectedVersion,
      patchMs: round(w.patchMs),
      expected: w.expected.size,
      delivered: w.delivered.size,
      ...stats([...w.delivered.values()]),
    })),
    clientLoopLagMaxMs: round(loopDelay.max / 1e6),
    hypothesis: {
      p95LeMs: HYPOTHESIS_P95_MS,
      holds: delivery.p95 !== null && delivery.p95 <= HYPOTHESIS_P95_MS && lateOrMissing === 0,
    },
  };

  const dir = join("docs", "perf", "runs");
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `${startedIso.replace(/[:.]/g, "-")}-board-fanout${RUN_LABEL ? `-${RUN_LABEL.replace(/[^\w.-]/g, "_")}` : ""}.json`,
  );
  writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`);

  console.log(
    `\ndelivery (from PATCH start) p50 ${delivery.p50} · p95 ${delivery.p95} · p99 ${delivery.p99} · max ${delivery.max} ms ` +
      `over ${latencies.length}/${expectedPairs} pairs; late/missing ${lateOrMissing}, duplicates ${duplicates}`,
  );
  console.log(`PATCH p95 ${patch.p95} ms · resets ${JSON.stringify(resets)} · reconnects ${summary.streams.reconnects}`);
  console.log(`client event-loop lag max ${summary.clientLoopLagMaxMs} ms`);
  console.log(`hypothesis p95 ≤ ${HYPOTHESIS_P95_MS} ms and 0 missing: ${summary.hypothesis.holds ? "HOLDS" : "FAILS"}`);
  console.log(`summary → ${file}`);
  console.log(`Prometheus window: ${startedIso} … ${summary.endedAt} (board_event_lag_seconds, board_sse_*)`);

  stopping = true;
  await cleanup();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
