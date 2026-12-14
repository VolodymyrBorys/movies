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
// MARKS (disruption drills: Redis restart, API rollout). Mark the moment of the disruption —
// press Enter in this terminal, or from another one `kill -USR2 <pid>` (the pid is printed at
// start), e.g. in the same command as the disruption:
//   kill -USR2 <pid>; brew services restart redis
//   kill -USR2 <pid>; kubectl -n movies rollout restart deploy/movies-api
// The summary then has a timeline per mark: resets by reason, refused/failed reconnects, how
// long until every stream was live again, and each write's time relative to the last mark.
// Use a long run so there is time before and after: WRITES=60 (≈ 3 min at 3 s).
//
// Each (write, stream) pair is classified:
//   delivered — the upsert arrived within DELIVERY_TIMEOUT_MS;
//   late      — it arrived, but later;
//   reloaded  — it did not arrive, but the stream got `reset` and was `ready` again after the
//               PATCH committed: the UI reloads the board on that `ready`, so the change is
//               shown — by the reload, not by the event (`reloadDelayMs`: commit → reload, i.e.
//               how long the open board did not show it);
//   missing   — none of these: a change the open board never shows (the failure that matters).
//
// Hypothesis (B7): delivery p95 ≤ 1.5 s, dominated by the 1 s outbox poll; 0 missing; resets
// only on purpose (Redis restart). Per-process cap: 200 streams → on the host with one API,
// CONNECTIONS > 200 are refused with 503 BOARD_STREAM_BUSY (reported, not retried).
//
// Side effects: WRITES PATCHes of one movie with its CURRENT status (version +WRITES, nothing
// visible changes, rank unchanged), each with If-Match; one login + logout; CONNECTIONS long
// requests against the API (and Envoy in kind). Nothing else is written. A PATCH that fails
// on the network (API down during a rollout) may or may not have committed: it is reported as
// failed and not measured; the next write re-reads the movie's version.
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
import { createInterface } from "node:readline";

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
/** Re-reading the movie after a failed PATCH (API down): give up after this long. */
const RECOVER_MS = 60_000;

const isHttps = BASE_URL.protocol === "https:";
// One agent for everything: unlimited sockets (each SSE stream holds one for its lifetime).
const agent = isHttps
  ? new https.Agent({ keepAlive: true, maxSockets: Infinity, rejectUnauthorized: !INSECURE_TLS })
  : new http.Agent({ keepAlive: true, maxSockets: Infinity });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const t0 = performance.now();
/** Seconds since the drill started, for log lines. */
const since = (at: number) => `+${((at - t0) / 1_000).toFixed(1)}s`;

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

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

/** readMovie, retried while the API is down (rollout / restart). */
async function readMovieWhenBack(id: string, auth: Record<string, string>): Promise<MovieState> {
  const deadline = performance.now() + RECOVER_MS;
  for (;;) {
    try {
      return await readMovie(id, auth);
    } catch (error: unknown) {
      if (performance.now() > deadline) throw new Error(`API not back after ${RECOVER_MS} ms: ${message(error)}`);
      await sleep(1_000);
    }
  }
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
  events = 0;
  readonly readyAt: number[] = [];
  readonly resetAt: { at: number; reason: string }[] = [];
  /** Reconnects answered with a non-200 (503 busy/unavailable, 502 during a rollout …). */
  readonly refusedAt: { at: number; code: string }[] = [];
  /** Network errors (API down, connection reset). */
  readonly errorAt: number[] = [];
  /** Server-side closes of an open stream (lifetime, reset, API shutdown / rollout). */
  readonly closedAt: number[] = [];
  readonly index: number;
  private readonly auth: Record<string, string>;
  private readonly onUpsert: DeliveryListener;
  private req: http.ClientRequest | null = null;
  private stopped = false;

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
              const parsed = errorCode(JSON.parse(text) as unknown);
              if (parsed !== "unknown") code = parsed;
            } catch {
              // keep the status (e.g. an Envoy 503 page during a rollout)
            }
            if (onFirstResponse) {
              this.refused = code; // initial open: report, don't retry
            } else {
              this.refusedAt.push({ at: performance.now(), code });
              const retryAfter = Number(res.headers["retry-after"] ?? 1);
              setTimeout(() => this.connect(), (Number.isFinite(retryAfter) ? retryAfter : 1) * 1_000);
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
          this.closedAt.push(performance.now());
          // Server-side close (lifetime 120 s ±10 %, reset, shutdown): resume at once, like the UI.
          this.reconnects += 1;
          setTimeout(() => this.connect(), 0);
        });
      },
    );
    req.on("error", () => {
      if (this.stopped) return;
      this.errorAt.push(performance.now());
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
        this.readyAt.push(performance.now());
        return;
      case "reset": {
        let reason = "unknown";
        try {
          const parsed = JSON.parse(data.join("\n")) as unknown;
          if (isRecord(parsed) && typeof parsed["reason"] === "string") reason = parsed["reason"];
        } catch {
          // keep unknown
        }
        this.resetAt.push({ at: performance.now(), reason });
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

  /** The first `ready` after `at`, or null (not live again yet). */
  readyAfter(at: number): number | null {
    return this.readyAt.find((t) => t > at) ?? null;
  }

  /**
   * The UI reloads the board on the first `ready` after a `reset`: the earliest such reload
   * after the PATCH committed (the reset itself may come before the write — the stream was
   * down during it — or after). Null: no reload ever showed the change.
   */
  reloadAfter(committedAt: number): number | null {
    let earliest: number | null = null;
    for (const { at } of this.resetAt) {
      const reload = this.readyAfter(at);
      if (reload !== null && reload > committedAt && (earliest === null || reload < earliest)) earliest = reload;
    }
    return earliest;
  }
}

// --- measurement ----------------------------------------------------------------------------

interface WriteRecord {
  n: number;
  expectedVersion: number;
  startedAt: number;
  committedAt: number | null; // PATCH response received
  patchMs: number | null;
  patchStatus: number | null; // 0 = network error
  patchError: string | null;
  expected: Set<number>; // streams that were ready when the write started
  delivered: Map<number, number>; // stream → latency ms (from the PATCH request start)
  duplicates: number;
}

interface Mark {
  n: number;
  at: number;
  iso: string;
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

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
}

type PairClass = "delivered" | "late" | "reloaded" | "missing";

function classify(write: WriteRecord, stream: BoardStream): { kind: PairClass; reloadDelayMs?: number } {
  const latency = write.delivered.get(stream.index);
  if (latency !== undefined) return { kind: latency <= DELIVERY_TIMEOUT_MS ? "delivered" : "late" };
  const reload = write.committedAt === null ? null : stream.reloadAfter(write.committedAt);
  if (reload !== null && write.committedAt !== null) return { kind: "reloaded", reloadDelayMs: reload - write.committedAt };
  return { kind: "missing" };
}

/** What happened to the streams after one mark (until the next mark or the end). */
function markTimeline(mark: Mark, until: number, streams: readonly BoardStream[]) {
  const inWindow = (at: number) => at >= mark.at && at < until;
  const resets = streams.flatMap((s) => s.resetAt.filter((r) => inWindow(r.at)));
  const refused = streams.flatMap((s) => s.refusedAt.filter((r) => inWindow(r.at)));
  const errors = streams.flatMap((s) => s.errorAt.filter(inWindow));
  const closes = streams.flatMap((s) => s.closedAt.filter(inWindow));
  const disrupted = streams.filter(
    (s) => s.resetAt.some((r) => inWindow(r.at)) || s.errorAt.some(inWindow) || s.refusedAt.some((r) => inWindow(r.at)),
  );
  // Back = the stream's first `ready` after its LAST disruption in the window.
  const backAfter = disrupted.map((s) => {
    const last = Math.max(
      ...s.resetAt.filter((r) => inWindow(r.at)).map((r) => r.at),
      ...s.errorAt.filter(inWindow),
      ...s.refusedAt.filter((r) => inWindow(r.at)).map((r) => r.at),
    );
    const ready = s.readyAfter(last);
    return ready === null ? null : ready - mark.at;
  });
  const back = backAfter.filter((ms): ms is number => ms !== null);
  return {
    mark: mark.n,
    at: mark.iso,
    resets: countBy(resets, (r) => r.reason),
    firstResetMs: resets.length > 0 ? round(Math.min(...resets.map((r) => r.at)) - mark.at) : null,
    refusedReconnects: countBy(refused, (r) => r.code),
    connectErrors: errors.length,
    serverCloses: closes.length,
    streamsDisrupted: disrupted.length,
    streamsNotBack: backAfter.length - back.length,
    allBackMs: back.length > 0 && back.length === backAfter.length ? round(Math.max(...back)) : null,
    backMs: stats(back),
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

  // Marks: Enter in this terminal or SIGUSR2.
  const marks: Mark[] = [];
  const addMark = (source: string) => {
    const at = performance.now();
    marks.push({ n: marks.length + 1, at, iso: new Date().toISOString() });
    console.log(`>>> MARK ${marks.length} (${source}) at ${since(at)}`);
  };
  const onUsr2 = () => addMark("SIGUSR2");
  process.on("SIGUSR2", onUsr2);
  const stdin = process.stdin.isTTY ? createInterface({ input: process.stdin }) : null;
  stdin?.on("line", () => addMark("Enter"));

  let stopping = false;
  const cleanup = async () => {
    process.off("SIGUSR2", onUsr2);
    stdin?.close();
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
  console.log(`pid ${process.pid} — mark a disruption: Enter here, or: kill -USR2 ${process.pid}`);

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

  const refused = countBy(
    streams.filter((s) => s.refused !== null),
    (s) => s.refused ?? "",
  );
  const readyCount = streams.filter((s) => s.ready).length;
  console.log(`streams: ${CONNECTIONS} requested, ${readyCount} ready, refused ${JSON.stringify(refused)}`);
  if (readyCount === 0) throw new Error("no stream became ready — nothing to measure");

  for (let n = 1; n <= WRITES && !stopping; n++) {
    const record: WriteRecord = {
      n,
      expectedVersion: movie.version + 1,
      startedAt: performance.now(),
      committedAt: null,
      patchMs: null,
      patchStatus: null,
      patchError: null,
      expected: new Set(streams.filter((s) => s.ready && s.refused === null).map((s) => s.index)),
      delivered: new Map(),
      duplicates: 0,
    };
    writes.push(record);
    pendingByVersion.set(record.expectedVersion, record);

    let res: JsonResponse | null = null;
    try {
      res = await requestJson(
        "PATCH",
        `/v1/movies/${encodeURIComponent(movie.id)}`,
        { ...auth, "If-Match": `"${movie.version}"` },
        { status: movie.status },
      );
    } catch (error: unknown) {
      record.patchError = message(error);
    }
    record.patchMs = performance.now() - record.startedAt;
    record.patchStatus = res?.status ?? 0;
    const data = res !== null && isRecord(res.body) ? res.body["data"] : undefined;

    if (res?.status === 200 && isRecord(data) && typeof data["version"] === "number") {
      record.committedAt = performance.now();
      movie = { ...movie, version: data["version"] };
      if (data["version"] !== record.expectedVersion) {
        console.warn(`write ${n}: version ${data["version"]}, expected ${record.expectedVersion}`);
      }
    } else {
      // 412 = someone else wrote the movie; 0 = network error (API down: committed or not —
      // unknown). Not measured; re-read the version (waiting for the API) and go on.
      const why = res === null ? `network error (${record.patchError})` : `HTTP ${res.status} ${errorCode(res.body)}`;
      console.warn(`write ${String(n).padStart(3)} ${since(record.startedAt)}: PATCH → ${why}; not measured`);
      pendingByVersion.delete(record.expectedVersion);
      movie = await readMovieWhenBack(movie.id, auth);
      const rest = record.startedAt + WRITE_INTERVAL_MS - performance.now();
      if (rest > 0 && n < WRITES) await sleep(rest);
      continue;
    }

    const waitUntil = record.startedAt + DELIVERY_TIMEOUT_MS;
    while (performance.now() < waitUntil && record.delivered.size < record.expected.size && !stopping) {
      await sleep(50);
    }
    const got = stats([...record.delivered.values()]);
    console.log(
      `write ${String(n).padStart(3)} ${since(record.startedAt)}: PATCH ${record.patchStatus} ` +
        `${Math.round(record.patchMs)} ms · delivered ${record.delivered.size}/${record.expected.size} · ` +
        `p50 ${got.p50} p95 ${got.p95} max ${got.max} ms`,
    );
    const rest = record.startedAt + WRITE_INTERVAL_MS - performance.now();
    if (rest > 0 && n < WRITES) await sleep(rest);
  }

  // Late arrivals and reloads after the last writes.
  await sleep(Math.min(5_000, DELIVERY_TIMEOUT_MS));
  loopDelay.disable();
  const endedAt = performance.now();

  const measured = writes.filter((w) => w.committedAt !== null);
  const latencies: number[] = [];
  const reloadDelays: number[] = [];
  const pairs: Record<PairClass, number> = { delivered: 0, late: 0, reloaded: 0, missing: 0 };
  let duplicates = 0;
  const lastMarkBefore = (at: number) => [...marks].reverse().find((m) => m.at <= at) ?? null;
  const perWrite = measured.map((write) => {
    duplicates += write.duplicates;
    const classes: Record<PairClass, number> = { delivered: 0, late: 0, reloaded: 0, missing: 0 };
    for (const index of write.expected) {
      const stream = streams[index];
      if (stream === undefined) continue;
      const { kind, reloadDelayMs } = classify(write, stream);
      classes[kind] += 1;
      pairs[kind] += 1;
      if (reloadDelayMs !== undefined) reloadDelays.push(reloadDelayMs);
      const latency = write.delivered.get(index);
      if (kind === "delivered" && latency !== undefined) latencies.push(latency);
    }
    const mark = lastMarkBefore(write.startedAt);
    return {
      n: write.n,
      version: write.expectedVersion,
      sinceStartS: round((write.startedAt - t0) / 1_000),
      sinceMarkS: mark === null ? null : round((write.startedAt - mark.at) / 1_000),
      patchMs: round(write.patchMs),
      expected: write.expected.size,
      ...classes,
      ...stats([...write.delivered.values()].filter((ms) => ms <= DELIVERY_TIMEOUT_MS)),
    };
  });
  const failedWrites = writes
    .filter((w) => w.committedAt === null)
    .map((w) => ({ n: w.n, sinceStartS: round((w.startedAt - t0) / 1_000), status: w.patchStatus, error: w.patchError }));

  const resets = countBy(
    streams.flatMap((s) => s.resetAt),
    (r) => r.reason,
  );
  const timeline = marks.map((mark, i) => markTimeline(mark, marks[i + 1]?.at ?? endedAt, streams));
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
      refused,
      reconnects: streams.reduce((sum, s) => sum + s.reconnects, 0),
      refusedReconnects: countBy(
        streams.flatMap((s) => s.refusedAt),
        (r) => r.code,
      ),
      connectErrors: streams.reduce((sum, s) => sum + s.errorAt.length, 0),
      resets,
      eventsReceived: streams.reduce((sum, s) => sum + s.events, 0),
    },
    writes: { attempted: writes.length, measured: measured.length, failed: failedWrites },
    deliveryMsFromPatchStart: delivery,
    patchMs: patch,
    pairs: { expected: Object.values(pairs).reduce((a, b) => a + b, 0), ...pairs, duplicates },
    reloadDelayMs: stats(reloadDelays),
    marks: timeline,
    perWrite,
    clientLoopLagMaxMs: round(loopDelay.max / 1e6),
    hypothesis: {
      p95LeMs: HYPOTHESIS_P95_MS,
      holds: delivery.p95 !== null && delivery.p95 <= HYPOTHESIS_P95_MS && pairs.missing === 0,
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
    `\ndelivery (from PATCH start) p50 ${delivery.p50} · p95 ${delivery.p95} · p99 ${delivery.p99} · max ${delivery.max} ms`,
  );
  console.log(
    `pairs: ${summary.pairs.expected} expected · delivered ${pairs.delivered} · late ${pairs.late} · ` +
      `reloaded ${pairs.reloaded} · MISSING ${pairs.missing} · duplicates ${duplicates}`,
  );
  if (reloadDelays.length > 0) {
    const r = summary.reloadDelayMs;
    console.log(`reloaded: commit → board reload p50 ${r.p50} · p95 ${r.p95} · max ${r.max} ms`);
  }
  console.log(
    `PATCH p95 ${patch.p95} ms · failed writes ${failedWrites.length} · resets ${JSON.stringify(resets)} · ` +
      `reconnects ${summary.streams.reconnects} · refused reconnects ${JSON.stringify(summary.streams.refusedReconnects)}`,
  );
  for (const t of timeline) {
    console.log(
      `mark ${t.mark} (${t.at}): resets ${JSON.stringify(t.resets)} (first after ${t.firstResetMs} ms) · ` +
        `refused ${JSON.stringify(t.refusedReconnects)} · connect errors ${t.connectErrors} · ` +
        `server closes ${t.serverCloses} · ` +
        `${t.streamsDisrupted} streams disrupted, ${t.streamsNotBack} not back · all back after ${t.allBackMs} ms`,
    );
  }
  console.log(`client event-loop lag max ${summary.clientLoopLagMaxMs} ms`);
  console.log(`hypothesis p95 ≤ ${HYPOTHESIS_P95_MS} ms and 0 missing: ${summary.hypothesis.holds ? "HOLDS" : "FAILS"}`);
  console.log(`summary → ${file}`);
  console.log(`Prometheus window: ${startedIso} … ${summary.endedAt} (board_event_lag_seconds, board_sse_*)`);

  stopping = true;
  await cleanup();
}

main().catch((error: unknown) => {
  console.error(message(error));
  process.exit(1);
});
