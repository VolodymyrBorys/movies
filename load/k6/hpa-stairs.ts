// P9.5d HPA on CPU: stepped read load against the kind cluster (NodePort) while the
// HorizontalPodAutoscaler scales movies-api between 2 and 4 pods. Pass = zero failed requests
// through every scale-out and scale-in (a scale-in is a graceful pod termination).
//
//   npm run k6:hpa -- -e RUN_LABEL=h1
//   npm run k6:hpa -- -e STAGES=100:1m,400:3m,100:6m -e RUN_LABEL=short
//
// STAGES = rate:duration,... (req/s held for the duration; 10 s ramp between steps). Default
// 100 → 400 → 800 → 100 ≈ 16.5 min; the last step outlasts the 300 s scale-down window.
// Step boundaries = measuredFrom (in the summary) + cumulative durations: line them up with the
// HPA watch loop's timestamps. Same reads as rollout.ts (list = cached, by id = primary).

import http from "k6/http";
import exec from "k6/execution";
import { check } from "k6";
import { Counter } from "k6/metrics";
import type { Options } from "k6/options";
import {
  BASE_URL,
  durationSeconds,
  envInt,
  LOAD_TAGS,
  type MeasuredSetupData,
  type SummaryData,
  SUMMARY_TREND_STATS,
  writeSummary,
} from "./lib/common.ts";

const RAMP = "10s";
const STAGES_RAW = __ENV.STAGES || "100:2m,400:4m,800:4m,100:6m";
const MAX_VUS = envInt("MAX_VUS", 400);
const PRE_VUS = envInt("PRE_VUS", 50);

interface Step {
  rate: number;
  duration: string;
}

function parseStages(raw: string): Step[] {
  const steps = raw.split(",").map((part) => {
    const [rateRaw, duration] = part.trim().split(":");
    const rate = Number(rateRaw);
    if (!Number.isInteger(rate) || rate < 1 || duration === undefined) {
      throw new Error(`STAGES: bad step "${part}", expected rate:duration like 400:4m`);
    }
    durationSeconds(duration); // throws on a malformed duration
    return { rate, duration };
  });
  if (steps.length === 0) throw new Error("STAGES is empty");
  return steps;
}

const STEPS = parseStages(STAGES_RAW);
const FIRST = STEPS[0] as Step;

export const options: Options = {
  scenarios: {
    hpa_stairs: {
      executor: "ramping-arrival-rate",
      startRate: FIRST.rate,
      timeUnit: "1s",
      preAllocatedVUs: PRE_VUS,
      maxVUs: MAX_VUS,
      // Hold each step; a short linear ramp into the next one.
      stages: STEPS.flatMap((step, i) => [
        ...(i === 0 ? [] : [{ target: step.rate, duration: RAMP }]),
        { target: step.rate, duration: step.duration },
      ]),
    },
  },
  thresholds: {
    "http_req_failed{phase:load}": ["rate==0"],
    "http_reqs{phase:load}": ["count>0"],
    // > 0 = the generator (or Docker Desktop's port proxy), not the cluster, was the limit.
    dropped_iterations: ["count<1"],
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
};

const connErrors = new Counter("hpa_conn_errors");
const http5xx = new Counter("hpa_http_5xx");
const otherErrors = new Counter("hpa_other_errors");

interface StairsSetupData extends MeasuredSetupData {
  ids: string[];
}

const LIST_URL = `${BASE_URL}/v1/movies?limit=20`;
const LIST_PARAMS = { tags: { name: "GET /v1/movies", ...LOAD_TAGS }, timeout: "10s" };
const BY_ID_PARAMS = { tags: { name: "GET /v1/movies/:id", ...LOAD_TAGS }, timeout: "10s" };

export function setup(): StairsSetupData {
  const res = http.get(`${BASE_URL}/v1/movies?limit=100`, {
    tags: { name: "setup: ids" },
    timeout: "10s",
  });
  if (res.status !== 200) {
    throw new Error(`setup GET /v1/movies answered ${res.status}`);
  }
  const data = (res.json() as { data?: unknown }).data;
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

export default function (data: StairsSetupData): void {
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

  if (logged < 5) {
    logged += 1;
    const at = (Date.now() - Date.parse(data.measuredFrom)) / 1000;
    console.warn(
      `failure at ${at.toFixed(2)}s status=${res.status} error_code=${res.error_code} ` +
        `error=${JSON.stringify(res.error)} url=${res.request.url}`,
    );
  }
}

const baseSummary = writeSummary("hpa-stairs", {
  stages: STAGES_RAW,
  preAllocatedVUs: PRE_VUS,
  maxVUs: MAX_VUS,
});

function count(data: SummaryData, name: string): number {
  return data.metrics[name]?.values.count ?? 0;
}

export function handleSummary(data: SummaryData): Record<string, string> {
  const line =
    `failures conn ${count(data, "hpa_conn_errors")}  5xx ${count(data, "hpa_http_5xx")}  ` +
    `other ${count(data, "hpa_other_errors")}\n`;
  const out = baseSummary(data);
  out.stdout = `${out.stdout ?? ""}${line}`;
  return out;
}
