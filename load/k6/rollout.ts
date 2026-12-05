// P9.5 rolling update under load: steady read traffic against the kind cluster while
// `kubectl -n movies rollout restart deploy/movies-api` replaces the API pods. Pass = zero
// failed requests; the summary splits failures into connection-level (status 0: refused,
// reset, timeout) and HTTP 5xx, with the time of the first and last one (seconds from start),
// to line them up with the rollout.
//
//   npm run k6:rollout -- -e RUN_LABEL=r1                # keep-alive (k6 default)
//   npm run k6:rollout -- -e REUSE=0 -e RUN_LABEL=r2     # a new TCP connection per request
//   ... ~30 s in, from another terminal:
//   kubectl --context kind-movies -n movies rollout restart deploy/movies-api
//
// Why REUSE=0 exists: kube-proxy picks a pod per TCP connection. With keep-alive, endpoint
// removal does not move existing connections, so they keep hitting the terminating pod until
// it closes them; REUSE=0 isolates the endpoint-propagation part (SHUTDOWN_DELAY_MS).
// Reads only (list = Redis-cached, by id = primary): no writes into the app database.

import http from "k6/http";
import exec from "k6/execution";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";
import type { Options } from "k6/options";
import {
  BASE_URL,
  envDuration,
  envInt,
  LOAD_TAGS,
  type MeasuredSetupData,
  type SummaryData,
  SUMMARY_TREND_STATS,
  writeSummary,
} from "./lib/common.ts";

const RATE = envInt("RATE", 100);
const DURATION = envDuration("DURATION", "3m");
const PRE_VUS = envInt("PRE_VUS", Math.max(10, Math.ceil(RATE / 5)));
const MAX_VUS = envInt("MAX_VUS", Math.max(50, RATE * 2));
const REUSE = __ENV.REUSE !== "0";
// Per-VU cap on logged failures: R3 (no shutdown delay) may produce hundreds.
const LOG_PER_VU = 5;

export const options: Options = {
  noConnectionReuse: !REUSE,
  scenarios: {
    rollout: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: PRE_VUS,
      maxVUs: MAX_VUS,
    },
  },
  // No latency threshold: a rollout may raise latency; it is reported, the pass criterion
  // is errors. dropped_iterations > 0 = the generator, not the service, was the limit.
  thresholds: {
    "http_req_failed{phase:load}": ["rate==0"],
    "http_reqs{phase:load}": ["count>0"],
    dropped_iterations: ["count<1"],
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
};

const connErrors = new Counter("rollout_conn_errors");
const http5xx = new Counter("rollout_http_5xx");
const otherErrors = new Counter("rollout_other_errors");
// Seconds since the measured window started; min = first failure, max = last.
const failureAt = new Trend("rollout_failure_at_s");

interface RolloutSetupData extends MeasuredSetupData {
  ids: string[];
}

const LIST_URL = `${BASE_URL}/v1/movies?limit=20`;
const LIST_PARAMS = { tags: { name: "GET /v1/movies", ...LOAD_TAGS }, timeout: "10s" };
const BY_ID_PARAMS = { tags: { name: "GET /v1/movies/:id", ...LOAD_TAGS }, timeout: "10s" };

export function setup(): RolloutSetupData {
  const res = http.get(`${BASE_URL}/v1/movies?limit=100`, {
    tags: { name: "setup: ids" },
    timeout: "10s",
  });
  if (res.status !== 200) {
    throw new Error(`setup GET /v1/movies answered ${res.status}`);
  }
  const body: unknown = res.json();
  const data = (body as { data?: unknown }).data;
  const ids = Array.isArray(data)
    ? data
        .map((m: unknown) => (m as { id?: unknown }).id)
        .filter((id): id is string => typeof id === "string")
    : [];
  if (ids.length === 0) {
    throw new Error("setup: no movie ids in the first page");
  }
  return { ids, measuredFrom: new Date().toISOString() };
}

let logged = 0;

export default function (data: RolloutSetupData): void {
  const i = exec.scenario.iterationInTest;
  const id = data.ids[i % data.ids.length];
  const res =
    i % 2 === 0 || id === undefined
      ? http.get(LIST_URL, LIST_PARAMS)
      : http.get(`${BASE_URL}/v1/movies/${id}`, BY_ID_PARAMS);

  if (check(res, { "status 200": (r) => r.status === 200 })) return;

  if (res.status === 0) connErrors.add(1);
  else if (res.status >= 500) http5xx.add(1);
  else otherErrors.add(1);
  const at = (Date.now() - Date.parse(data.measuredFrom)) / 1000;
  failureAt.add(at);

  if (logged < LOG_PER_VU) {
    logged += 1;
    // error / error_code: k6's classification of status 0 (e.g. 1211 timeout, 1212 refused).
    console.warn(
      `failure at ${at.toFixed(2)}s status=${res.status} error_code=${res.error_code} ` +
        `error=${JSON.stringify(res.error)} url=${res.request.url}`,
    );
  }
}

const baseSummary = writeSummary("rollout", {
  rate: RATE,
  duration: DURATION,
  reuse: REUSE ? 1 : 0,
  preAllocatedVUs: PRE_VUS,
  maxVUs: MAX_VUS,
});

function count(data: SummaryData, name: string): number {
  return data.metrics[name]?.values.count ?? 0;
}

export function handleSummary(data: SummaryData): Record<string, string> {
  // Read before baseSummary: it deletes setup_data, not metrics, but keep the order obvious.
  const at = data.metrics["rollout_failure_at_s"]?.values;
  const lines = [
    `failures conn ${count(data, "rollout_conn_errors")}  5xx ${count(data, "rollout_http_5xx")}  ` +
      `other ${count(data, "rollout_other_errors")}` +
      (at ? `  first ${at.min?.toFixed(2)}s  last ${at.max?.toFixed(2)}s` : ""),
  ];
  const out = baseSummary(data);
  out.stdout = `${out.stdout ?? ""}${lines.join("\n")}\n`;
  return out;
}
