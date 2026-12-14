// Dead man's switch receiver (P1.3). Alertmanager sends the always-firing `Watchdog` alert here
// once a minute (route in observability/alertmanager/alertmanager.yml). When beats stop for
// longer than the timeout, the alerting pipeline itself is broken and this prints an ALARM.
//
//   node scripts/deadman.ts
//
// Env: DEADMAN_HOST (default 127.0.0.1), DEADMAN_PORT (default 9099),
//      DEADMAN_TIMEOUT_S (default 180 = three missed beats), DEADMAN_CHECK_S (default 5).
// GET /status → current state as JSON. Changes nothing outside this process.
//
// LAB: simplified — nobody watches this script, and the alarm is a terminal line + bell.
// Production: an external heartbeat service (different failure domain, e.g. a SaaS
// dead-man's-switch) that pages through a channel independent of Alertmanager.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { HeartbeatMonitor, isHeartbeat, type HeartbeatTransition } from "../src/utils/heartbeat-monitor.ts";

const HOST = process.env.DEADMAN_HOST ?? "127.0.0.1";
const PORT = intEnv("DEADMAN_PORT", 9099, 1, 65_535);
const TIMEOUT_S = intEnv("DEADMAN_TIMEOUT_S", 180, 10, 86_400);
const CHECK_S = intEnv("DEADMAN_CHECK_S", 5, 1, 3_600);
const MAX_BODY_BYTES = 256 * 1024;

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

const time = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const log = (line: string) => console.log(`${time(Date.now())}  ${line}`);

const monitor = new HeartbeatMonitor(Date.now(), TIMEOUT_S * 1_000);

function report(transition: HeartbeatTransition | null): void {
  if (transition === null) return;
  const silent = `${Math.round(transition.silentForMs / 1_000)}s`;
  if (transition.to === "missing") {
    // \x07 = terminal bell
    console.error(
      `\x07${time(transition.at)}  ALARM: no Watchdog heartbeat for ${silent} (timeout ${TIMEOUT_S}s) — ` +
        "Prometheus, rule evaluation or Alertmanager is down",
    );
  } else if (transition.from === "missing") {
    log(`RECOVERED: heartbeat back after ${silent} of silence`);
  } else {
    log(`first heartbeat received (${silent} after start)`);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/status") {
    send(res, 200, monitor.snapshot());
    return;
  }
  if (req.method !== "POST" || req.url !== "/heartbeat") {
    send(res, 404, { error: "not found" });
    return;
  }
  readBody(req).then(
    (text) => {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        send(res, 400, { error: "invalid JSON" });
        return;
      }
      if (!isHeartbeat(body)) {
        // Not a beat (wrong alert or shape): answer 200 so Alertmanager doesn't retry, but log it.
        log("webhook without a firing Watchdog ignored");
        send(res, 200, { accepted: false });
        return;
      }
      report(monitor.beat(Date.now()));
      send(res, 200, { accepted: true });
    },
    (error: unknown) => {
      if (!res.headersSent) send(res, 413, { error: error instanceof Error ? error.message : "read failed" });
    },
  );
});

server.on("error", (error) => {
  console.error(`deadman: cannot listen on ${HOST}:${PORT}: ${error.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}/heartbeat, timeout ${TIMEOUT_S}s, check every ${CHECK_S}s`);
});

const timer = setInterval(() => report(monitor.check(Date.now())), CHECK_S * 1_000);

function shutdown(): void {
  clearInterval(timer);
  const { state, beats } = monitor.snapshot();
  log(`stopping: state=${state}, beats=${beats}`);
  server.close(() => process.exit(0));
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
