// P7.5 rate-limit proof: POST /v1/rag/answer from one client at a fixed rate ABOVE the limit.
// Proves (thresholds): the number of requests let through matches the token-bucket formula,
// everything else is 429 with Retry-After, rejections are cheap (p99 of 429s), and nothing
// else fails (no 503 RATE_LIMIT_UNAVAILABLE, no pipeline errors).
//
//   k6 run -e RATE=5 -e DURATION=2m load/k6/rate-limit.ts
//   (= npm run k6:ratelimit -- -e RATE=5)
//
// Preconditions (owner):
// - API running with RAG configured (Ollama + Qdrant), Gemini stub as by default — no
//   billable call. The question below retrieves no context from the local collection
//   (hand-written chunks of scripts/test-qdrant-upsert.ts; checked 2026-12-03:
//   includedChunks 0), so allowed requests run embed + search and return 200 with
//   generationSkipped. Irrelevant to the proof: the limiter decides before the pipeline.
// - Buckets full at the start: no POST /v1/rag/answer for ≥ 60 s before the run (a bucket
//   key expires once it would be full again). Otherwise the lower bound fails — seen
//   2026-12-02: a run 47 s after the previous one started with ~8 of 10 tokens.
// - After changing a RATE_LIMIT_* variable, restart the API with it in the process env
//   (`node --env-file` does not override variables already set). The check
//   "server per-IP limit = PER_IP_PER_MIN" (RateLimit-Limit header) catches a mismatch.
// - k6 must know the server's limits: pass the same values as the API's env
//   (-e PER_IP_PER_MIN=… -e GLOBAL_PER_MIN=…), defaults = the API defaults (10, 60).
//   One k6 run = one session = one user (P12.4: the client bucket is per user, the env names
//   still say PER_IP), so the client bucket binds first. To see the global bucket
//   bind: start the API with RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN=600 and pass
//   -e PER_IP_PER_MIN=600 (then `limited_global` in rate_limit_decisions_total).
//
// - P12.5: POST /v1/rag/answer needs a session (viewer+): export AUTH_EMAIL / AUTH_PASSWORD
//   (lib/auth.ts). Use a user that made no POST /v1/rag/answer in the last 60 s (its bucket).
//
// Expected allowed count (both buckets full at t=0, offered rate above both refills):
//   min(RATE·D, C_ip + D·C_ip/60, C_global + D·C_global/60), D in seconds.
// Tolerance ±(2 + 5%): arrivals are discrete (a token refilled between two arrivals is
// spent only at the next one) and the run's edges are not exactly D.

import http from "k6/http";
import { authHeaders, login, logout, type AuthSetupData } from "./lib/auth.ts";
import { check } from "k6";
import { Counter } from "k6/metrics";
import type { Options } from "k6/options";
import {
  BASE_URL,
  durationSeconds,
  envDuration,
  envInt,
  LOAD_TAGS,
  type MeasuredSetupData,
  SUMMARY_TREND_STATS,
  writeSummary,
} from "./lib/common.ts";

const RATE = envInt("RATE", 5);
const DURATION = envDuration("DURATION", "2m");
const PER_IP_PER_MIN = envInt("PER_IP_PER_MIN", 10);
const GLOBAL_PER_MIN = envInt("GLOBAL_PER_MIN", 60);
// 2× the rate: an allowed request can take ~1 s (cold Ollama model) and a VU started mid-run
// comes too late for its tick — 2026-12-03: PRE_VUS 5 at RATE 5 → 1 dropped iteration.
const PRE_VUS = envInt("PRE_VUS", Math.max(10, RATE * 2));
const MAX_VUS = envInt("MAX_VUS", Math.max(20, RATE * 4));

const seconds = durationSeconds(DURATION);
const bucketBound = (perMinute: number) => perMinute + (seconds * perMinute) / 60;
const EXPECTED_ALLOWED = Math.floor(
  Math.min(RATE * seconds, bucketBound(PER_IP_PER_MIN), bucketBound(GLOBAL_PER_MIN)),
);
const TOLERANCE = Math.ceil(2 + EXPECTED_ALLOWED * 0.05);

if (EXPECTED_ALLOWED >= RATE * seconds) {
  throw new Error("RATE is not above the limit: every request would be allowed, nothing to prove");
}

const allowed = new Counter("rl_allowed");
const limited = new Counter("rl_limited");

const LOAD = "{phase:load}";

export const options: Options = {
  scenarios: {
    rate_limit: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: PRE_VUS,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: {
    [`rl_allowed${LOAD}`]: [
      `count>=${Math.max(0, EXPECTED_ALLOWED - TOLERANCE)}`,
      `count<=${EXPECTED_ALLOWED + TOLERANCE}`,
    ],
    [`rl_limited${LOAD}`]: ["count>0"],
    // 429 is an expected answer here (responseCallback): "failed" = anything but 200/429.
    [`http_req_failed${LOAD}`]: ["rate==0"],
    [`checks${LOAD}`]: ["rate==1"],
    // A rejection costs one Redis round-trip: cheap even while the allowed ones run the RAG
    // pipeline. (Allowed latency = embedding + search, reported, not judged here.)
    "http_req_duration{phase:load,status:429}": ["p(99)<50"],
    dropped_iterations: ["count<1"],
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
};

const ANSWER_URL = `${BASE_URL}/v1/rag/answer`;
const BODY = JSON.stringify({ question: "How does the outbox relay behave during a broker alarm?" });
const PARAMS = {
  headers: { "Content-Type": "application/json" },
  tags: { name: "POST /v1/rag/answer", ...LOAD_TAGS },
  // API answer deadline is 30 s (cold Ollama model load can take seconds).
  timeout: "35s",
  responseCallback: http.expectedStatuses(200, 429),
};

interface SetupData extends MeasuredSetupData, AuthSetupData {}

export function setup(): SetupData {
  // Readiness only: a POST here would spend a token and shift the expected count.
  const res = http.get(`${BASE_URL}/readyz`, { tags: { name: "setup: readyz" }, timeout: "10s" });
  if (res.status !== 200) {
    throw new Error(`GET /readyz answered ${res.status}`);
  }
  console.log(
    `expected allowed ${EXPECTED_ALLOWED} ± ${TOLERANCE} of ${RATE * seconds} ` +
      `(per IP ${PER_IP_PER_MIN}/min, global ${GLOBAL_PER_MIN}/min, ${seconds} s)`,
  );
  // Login spends no rag_answer token (own route auth_login).
  return { ...login(), measuredFrom: new Date().toISOString() };
}

export default function (data: SetupData): void {
  const res = http.post(ANSWER_URL, BODY, { ...PARAMS, headers: { ...PARAMS.headers, ...authHeaders(data) } });

  // Every answer (200 and 429) carries the server's per-client capacity: a mismatch means
  // the API runs with other limits than k6 assumes (e.g. env not applied, not restarted),
  // so the expected count is wrong — fail on this check, not only on rl_allowed.
  check(
    res,
    {
      "server per-IP limit = PER_IP_PER_MIN": (r) =>
        r.headers["Ratelimit-Limit"] === String(PER_IP_PER_MIN),
    },
    LOAD_TAGS,
  );

  if (res.status === 429) {
    limited.add(1, LOAD_TAGS);
    const retryAfter = Number(res.headers["Retry-After"]);
    check(
      res,
      {
        "429 has Retry-After ≥ 1 s (integer)": () => Number.isInteger(retryAfter) && retryAfter >= 1,
        "429 code RATE_LIMITED": (r) => r.json("error.code") === "RATE_LIMITED",
      },
      LOAD_TAGS,
    );
    return;
  }

  allowed.add(1, LOAD_TAGS);
  check(
    res,
    {
      "allowed → 200": (r) => r.status === 200,
      "allowed has RateLimit-Remaining": (r) => r.headers["Ratelimit-Remaining"] !== undefined,
    },
    LOAD_TAGS,
  );
}

export const handleSummary = writeSummary("rate-limit", {
  rate: RATE,
  duration: DURATION,
  perIpPerMin: PER_IP_PER_MIN,
  globalPerMin: GLOBAL_PER_MIN,
  expectedAllowed: EXPECTED_ALLOWED,
  tolerance: TOLERANCE,
  preAllocatedVUs: PRE_VUS,
  maxVUs: MAX_VUS,
});

export function teardown(data: SetupData): void {
  logout(data);
}
