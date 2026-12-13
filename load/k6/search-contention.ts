// P7.4 follow-up: does queue ingestion slow down query-time search? Hypothesis (2026-12-03,
// docs/progress/rag.md → Ingestion via queue → Live run): ingestion sends up to 32 concurrent
// embeds to the same local Ollama that embeds search queries, so a search during an ingest
// waits in Ollama's queue (ingest embed avg 0.61 s per call) and may hit the 5 s search
// deadline (504).
//
// Same load in two windows, compared:
//   baseline    [0, BASELINE)                          no ingestion
//   (gap)       [BASELINE, BASELINE + GAP)             owner starts the ingest loop; not measured
//   contention  [BASELINE + GAP, + CONTENTION)          ingest loop running
// POST /v1/knowledge-base/search (embed + Qdrant search; not rate limited, no Gemini).
//
// The run proves its own precondition: a probe reads the worker's /metrics every PROBE_S
// seconds and records whether `document_ingest_chunks_total` grew since the last read.
// Thresholds: no growth in baseline (clean control), growth in ≥ 80% of contention probes
// (the ingest really overlapped). Latency/504 numbers themselves are reported, not
// thresholds: they are the measurement.
//
//   npm run k6:contention              (defaults below; params after --)
//
// Owner, one terminal (host worker with EMBEDDING_PROVIDER=ollama, API with RAG config; the
// kind worker scaled to 0 — it consumes documents.ingest from the same broker and the probe
// reads only the host worker):
//   kubectl -n movies scale deploy/movies-worker --replicas=0
//   npm run k6:contention & sleep 65; for i in $(seq 1 15); do b=$(curl -s localhost:3002/metrics | awk '/^document_ingest_deliveries_total.*outcome="indexed"/{print $2}'); npm run -s ingest:documents -- eval/corpus --force > /dev/null; t=0; while [ "$(curl -s localhost:3002/metrics | awk '/^document_ingest_deliveries_total.*outcome="indexed"/{print $2}')" -lt $((b+6)) ] && [ $t -lt 60 ]; do sleep 1; t=$((t+1)); done; done; wait
//   kubectl -n movies scale deploy/movies-worker --replicas=1
// (sleep 65, not 60: k6 start-up + setup take a moment, and the baseline control fails if
// the first indexed chunk lands in its last probe.) Each round waits until the host worker
// has indexed all 6 corpus files (cap 60 s), then starts the next: rounds back to back, never
// overlapping. History: 2026-12-03 `sleep 10` between rounds → 72% < 80%; then `sleep 1` →
// three runs on 2026-12-13 at 0–5.6%: the rounds were only queued (the CLI returns at once),
// so each newer version superseded the queued older one (`superseded` 40, ~one real round of
// indexing per loop), and the kind worker took 4 of 6 documents. ~7 s per round (6 × 2.2 s
// / prefetch 2) → 15 rounds outlast the 90 s window.
// (--force makes a new version each round → real re-indexing of ~297 chunks; points are
// overwritten in place, the collection's content doesn't change.)

import http from "k6/http";
import { check, sleep } from "k6";
import exec from "k6/execution";
import { Counter, Rate } from "k6/metrics";
import type { RefinedResponse, ResponseType } from "k6/http";
import type { Options } from "k6/options";
import {
  BASE_URL,
  durationSeconds,
  envDuration,
  envInt,
  type MeasuredSetupData,
  SUMMARY_TREND_STATS,
  type SummaryData,
  writeSummary,
} from "./lib/common.ts";

const RATE_PER_S = envInt("RATE", 2);
const BASELINE = envDuration("BASELINE", "60s");
const GAP = envDuration("GAP", "30s");
const CONTENTION = envDuration("CONTENTION", "90s");
const PROBE_S = envInt("PROBE_S", 5);
const WORKER_METRICS_URL = __ENV.WORKER_METRICS_URL || "http://localhost:3002/metrics";
// Search deadline (src/modules/rag/rag-deadlines.ts SEARCH_DEADLINE_MS) + slack.
const CLIENT_TIMEOUT = "10s";

const baselineS = durationSeconds(BASELINE);
const contentionStartS = baselineS + durationSeconds(GAP);
const totalS = contentionStartS + durationSeconds(CONTENTION);

type Window = "baseline" | "contention";

const ingestActive = new Rate("ingest_active");
const deadlineExceeded = new Counter("search_deadline_exceeded");

function searchScenario(startS: number, duration: string, window: Window) {
  return {
    executor: "constant-arrival-rate" as const,
    exec: "search",
    rate: RATE_PER_S,
    timeUnit: "1s",
    startTime: `${startS}s`,
    duration,
    // Up to the client timeout per request in the worst case.
    preAllocatedVUs: Math.max(5, RATE_PER_S * 3),
    maxVUs: Math.max(20, RATE_PER_S * 12),
    tags: { window },
  };
}

export const options: Options = {
  scenarios: {
    baseline: searchScenario(0, BASELINE, "baseline"),
    contention: searchScenario(contentionStartS, CONTENTION, "contention"),
    ingest_probe: {
      executor: "constant-vus",
      exec: "probe",
      vus: 1,
      duration: `${totalS}s`,
    },
  },
  thresholds: {
    // Control: nothing indexed while the baseline is measured.
    "ingest_active{window:baseline}": ["rate==0"],
    // The ingest loop overlapped the contention window (small holes between rounds allowed).
    "ingest_active{window:contention}": ["rate>=0.8"],
    // Submetrics for the per-window report (always pass; deadline-sized bound).
    "http_req_duration{window:baseline}": ["max>=0"],
    "http_req_duration{window:contention}": ["max>=0"],
    "http_req_failed{window:baseline}": ["rate==0"],
    "http_req_failed{window:contention}": ["rate>=0"],
    "search_deadline_exceeded{window:baseline}": ["count>=0"],
    "search_deadline_exceeded{window:contention}": ["count>=0"],
    // Search requests only (probes and setup excluded) for the common summary lines.
    "http_req_duration{phase:load}": ["max>=0"],
    "http_req_failed{phase:load}": ["rate>=0"],
    "http_reqs{phase:load}": ["count>0"],
    dropped_iterations: ["count<1"],
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
};

const SEARCH_URL = `${BASE_URL}/v1/knowledge-base/search`;
const QUERY = __ENV.QUERY || "How does the outbox relay publish messages to RabbitMQ?";
const BODY = JSON.stringify({ query: QUERY, limit: 5 });

type Res = RefinedResponse<ResponseType | undefined>;

function jsonAt(res: Res, path: string): unknown {
  try {
    return res.json(path);
  } catch {
    return undefined;
  }
}

export function setup(): MeasuredSetupData {
  const ready = http.get(`${BASE_URL}/readyz`, { tags: { name: "setup: readyz" }, timeout: "10s" });
  if (ready.status !== 200) throw new Error(`GET /readyz answered ${ready.status}`);
  const metrics = http.get(WORKER_METRICS_URL, { tags: { name: "setup: worker metrics" }, timeout: "5s" });
  if (chunksTotal(metrics.body) === null) {
    throw new Error(`no document_ingest_chunks_total at ${WORKER_METRICS_URL} (worker running?)`);
  }
  console.log(
    `search ${RATE_PER_S}/s: baseline 0..${baselineS}s, start the ingest loop at ${baselineS}s, ` +
      `contention ${contentionStartS}..${totalS}s`,
  );
  return { measuredFrom: new Date().toISOString() };
}

// Per VU: log the first non-200 so a failed control says why. Metadata only.
let reportedMismatch = false;

export function search(): void {
  const window = exec.scenario.name as Window;
  const tags = { name: "POST /v1/knowledge-base/search", phase: "load" };
  const res = http.post(SEARCH_URL, BODY, {
    headers: { "Content-Type": "application/json" },
    tags,
    timeout: CLIENT_TIMEOUT,
    responseCallback: http.expectedStatuses(200),
  });

  const deadline = res.status === 504 && jsonAt(res, "error.code") === "DEADLINE_EXCEEDED";
  deadlineExceeded.add(deadline ? 1 : 0, { window });
  check(res, { "200 with retrieved chunks": (r) => r.status === 200 && Number(jsonAt(r, "data.retrievedChunks")) > 0 });
  if (res.status !== 200 && !reportedMismatch) {
    reportedMismatch = true;
    console.warn(
      `non-200 in ${window}: ` +
        JSON.stringify({ status: res.status, durationMs: Math.round(res.timings.duration), errorCode: jsonAt(res, "error.code") }),
    );
  }
}

const CHUNKS_LINE = /^document_ingest_chunks_total(?:\{[^}]*\})? ([0-9.e+]+)$/m;

function chunksTotal(body: unknown): number | null {
  if (typeof body !== "string") return null;
  const match = CHUNKS_LINE.exec(body);
  return match ? Number(match[1]) : null;
}

// Single VU (constant-vus 1): module state is this probe's own.
let lastChunks: number | null = null;

export function probe(): void {
  const res = http.get(WORKER_METRICS_URL, { tags: { name: "probe: worker metrics" }, timeout: "5s" });
  const chunks = chunksTotal(res.body);
  const elapsedS = exec.instance.currentTestRunDuration / 1000;
  const window: Window | null =
    elapsedS < baselineS ? "baseline" : elapsedS >= contentionStartS ? "contention" : null;

  if (chunks !== null && lastChunks !== null && window !== null) {
    ingestActive.add(chunks > lastChunks, { window });
  }
  if (chunks !== null) lastChunks = chunks;
  sleep(PROBE_S);
}

const baseSummary = writeSummary("search-contention", {
  ratePerS: RATE_PER_S,
  baseline: BASELINE,
  gap: GAP,
  contention: CONTENTION,
  query: QUERY,
});

function windowLine(data: SummaryData, window: Window): string {
  const d = data.metrics[`http_req_duration{window:${window}}`]?.values ?? {};
  const failed = data.metrics[`http_req_failed{window:${window}}`]?.values ?? {};
  const timeouts = data.metrics[`search_deadline_exceeded{window:${window}}`]?.values ?? {};
  const active = data.metrics[`ingest_active{window:${window}}`]?.values ?? {};
  const ms = (v: number | undefined) => (typeof v === "number" ? v.toFixed(1) : "n/a");
  return (
    `${window.padEnd(10)} n ${d.count ?? 0}  med ${ms(d.med)}  p95 ${ms(d["p(95)"])}  p99 ${ms(d["p(99)"])}  ` +
    `max ${ms(d.max)} ms  failed ${ms((failed.rate ?? 0) * 100)}%  504 ${timeouts.count ?? 0}  ` +
    `ingest-active probes ${ms((active.rate ?? 0) * 100)}%`
  );
}

export function handleSummary(data: SummaryData): Record<string, string> {
  const result = baseSummary(data);
  result.stdout = `${result.stdout ?? ""}${windowLine(data, "baseline")}\n${windowLine(data, "contention")}\n`;
  return result;
}
