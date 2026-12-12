// P7.6 fault exercises on POST /v1/rag/answer against the fault-injecting fake Gemini client
// (RAG_ANSWER_GENERATOR=fault, src/modules/rag/generation/fault-gemini.client.ts). Never
// calls Gemini. One MODE per run; the API must be (re)started with that mode's env — k6
// cannot read it, so every mode checks a response property that only that env produces
// (a wrong env fails the checks instead of "passing" against the stub).
//
//   npm run k6:rag -- -e MODE=storm
//
// | MODE     | API env (RAG_ANSWER_GENERATOR=fault +)          | k6 default load       | Expected per request                                  |
// | -------- | ----------------------------------------------- | --------------------- | ----------------------------------------------------- |
// | healthy  | RAG_FAULT_LATENCY_MS=2000 RAG_FAULT_FAILURE_RATE=0   | 6/min, 5m        | 200, model "fault", generationSkipped false, ≥ L      |
// | flaky    | RAG_FAULT_LATENCY_MS=500  RAG_FAULT_FAILURE_RATE=0.3 | 6/min, 20m       | 200 or 503 DEPENDENCY_UNAVAILABLE; ≥ 90% 200 (≈ 97%)  |
// | storm    | RAG_FAULT_LATENCY_MS=2000 RAG_FAULT_FAILURE_RATE=1   | 6/min, 20m       | 503 DEPENDENCY_UNAVAILABLE after 3 attempts: ≥ 3L + 3 s |
// | deadline | RAG_FAULT_LATENCY_MS=31000 RAG_FAULT_FAILURE_RATE=0  | 4/min, 5m        | 504 DEADLINE_EXCEEDED at ~30 s (answer deadline)      |
// | cancel   | RAG_FAULT_LATENCY_MS=5000 RAG_FAULT_FAILURE_RATE=0 + RATE_LIMIT_RAG_ANSWER_PER_IP_PER_MIN=1200 RATE_LIMIT_RAG_ANSWER_GLOBAL_PER_MIN=1200 | 300/min, 2m, client timeout 1 s | k6 gives up after 1 s (status 0) → server aborts the request (499, generation cancelled) |
//
// Preconditions (owner):
// - RAG configured (Ollama + Qdrant) and the question below retrieves a non-empty context
//   (score ≥ nomic minScore 0.65): otherwise the answer is 200 with generationSkipped and
//   no generation runs. `healthy` checks it — run it first.
// - k6 must know the fake latency: -e FAULT_LATENCY_MS=<RAG_FAULT_LATENCY_MS> when it is not
//   the mode's default above.
// - Rate limits: every mode except `cancel` stays below the default per-IP limit (10/min)
//   with no other answer traffic from this host. `cancel` needs the raised limits above; a
//   429 fails the "not rate limited" check.
// - API restart between modes (fault settings are read at start). After a restart wait one
//   scrape (15 s) before starting, so the first counter samples exist.
//
// Alert expectations (rules: observability/prometheus/rules/{rag,slo}.rules.yml; runbooks:
// docs/progress/observability.md) are listed per mode in docs/perf/baseline.md → P7.6.

import http from "k6/http";
import { authHeaders, login, logout, type AuthSetupData } from "./lib/auth.ts";
import { check } from "k6";
import { Rate } from "k6/metrics";
import type { RefinedResponse, ResponseType } from "k6/http";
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

type Mode = "healthy" | "flaky" | "storm" | "deadline" | "cancel";

interface ModeDefaults {
  ratePerMin: number;
  duration: string;
  faultLatencyMs: number;
  /** k6 client timeout; > the API answer deadline except for `cancel`. */
  clientTimeout: string;
  /** Rough upper bound of one request, for the VU pool size. */
  expectedSeconds: (latencyMs: number) => number;
}

// Server constants the expectations depend on (keep in sync):
// src/modules/rag/rag-deadlines.ts ANSWER_DEADLINE_MS; gemini-generate.ts MAX_ATTEMPTS = 3,
// INITIAL_RETRY_DELAY_MS = 1000 (backoff 1 s, 2 s) + jitter < 250 ms per retry.
const ANSWER_DEADLINE_MS = 30_000;
const STORM_BACKOFF_MS = 1_000 + 2_000;
const STORM_JITTER_MAX_MS = 2 * 250;
// Embedding + search before generation, and HTTP overhead: generous on purpose (Ollama on
// the host, cold model load), the lower bounds are what prove the mechanism.
const SLACK_MS = 3_000;

const MODES: Record<Mode, ModeDefaults> = {
  healthy: {
    ratePerMin: 6,
    duration: "5m",
    faultLatencyMs: 2_000,
    clientTimeout: "40s",
    expectedSeconds: (l) => (l + SLACK_MS) / 1000,
  },
  flaky: {
    ratePerMin: 6,
    duration: "20m",
    faultLatencyMs: 500,
    clientTimeout: "40s",
    expectedSeconds: (l) => (3 * l + STORM_BACKOFF_MS + STORM_JITTER_MAX_MS + SLACK_MS) / 1000,
  },
  storm: {
    ratePerMin: 6,
    duration: "20m",
    faultLatencyMs: 2_000,
    clientTimeout: "40s",
    expectedSeconds: (l) => (3 * l + STORM_BACKOFF_MS + STORM_JITTER_MAX_MS + SLACK_MS) / 1000,
  },
  deadline: {
    ratePerMin: 4,
    duration: "5m",
    faultLatencyMs: 31_000,
    clientTimeout: "40s",
    expectedSeconds: () => (ANSWER_DEADLINE_MS + SLACK_MS) / 1000,
  },
  cancel: {
    ratePerMin: 300,
    duration: "2m",
    faultLatencyMs: 5_000,
    clientTimeout: "1s",
    expectedSeconds: () => 1,
  },
};

const MODE = (__ENV.MODE || "healthy") as Mode;
if (!(MODE in MODES)) {
  throw new Error(`MODE must be one of ${Object.keys(MODES).join(", ")}, got "${MODE}"`);
}
const defaults = MODES[MODE];

const RATE_PER_MIN = envInt("RATE_PER_MIN", defaults.ratePerMin);
const DURATION = envDuration("DURATION", defaults.duration);
const FAULT_LATENCY_MS = envInt("FAULT_LATENCY_MS", defaults.faultLatencyMs);
const CLIENT_TIMEOUT = envDuration("CLIENT_TIMEOUT", defaults.clientTimeout);
const clientTimeoutMs = durationSeconds(CLIENT_TIMEOUT) * 1000;
const inFlight = Math.ceil((RATE_PER_MIN / 60) * defaults.expectedSeconds(FAULT_LATENCY_MS));
const PRE_VUS = envInt("PRE_VUS", Math.max(5, inFlight * 2));
const MAX_VUS = envInt("MAX_VUS", Math.max(20, PRE_VUS * 4));

if (MODE === "cancel" && clientTimeoutMs >= FAULT_LATENCY_MS) {
  throw new Error("cancel: CLIENT_TIMEOUT must be shorter than FAULT_LATENCY_MS");
}
if (MODE === "deadline" && FAULT_LATENCY_MS <= ANSWER_DEADLINE_MS) {
  throw new Error(`deadline: FAULT_LATENCY_MS must exceed the ${ANSWER_DEADLINE_MS} ms deadline`);
}

// Share of measured requests that ended as this mode expects (per-response checks below).
const expectedOutcome = new Rate("rag_expected_outcome");
const answered200 = new Rate("rag_answered_200");

const LOAD = "{phase:load}";

function thresholds(): NonNullable<Options["thresholds"]> {
  const common: NonNullable<Options["thresholds"]> = {
    // Abort on the first unexpected response: a wrong API env (stub, other fault settings)
    // or an empty context shows in the first request — no point waiting out the duration.
    [`rag_expected_outcome${LOAD}`]: [{ threshold: "rate==1", abortOnFail: true }],
    [`checks${LOAD}`]: ["rate==1"],
    dropped_iterations: ["count<1"],
  };
  if (MODE === "flaky") {
    // P(all 3 attempts fail) = 0.3³ ≈ 2.7% → ≈ 97% answered; 90% leaves room for chance.
    common[`rag_answered_200${LOAD}`] = ["rate>=0.9"];
  }
  if (MODE === "healthy") {
    // Answer SLO latency objective: 95% of non-429 answers ≤ 5 s.
    common[`http_req_duration${LOAD}`] = ["p(95)<5000"];
  }
  return common;
}

export const options: Options = {
  scenarios: {
    rag_answer: {
      executor: "constant-arrival-rate",
      rate: RATE_PER_MIN,
      timeUnit: "1m",
      duration: DURATION,
      preAllocatedVUs: PRE_VUS,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: thresholds(),
  summaryTrendStats: SUMMARY_TREND_STATS,
};

const EXPECTED_STATUSES: Record<Exclude<Mode, "cancel">, number[]> = {
  healthy: [200],
  flaky: [200, 503],
  storm: [503],
  deadline: [504],
};

const ANSWER_URL = `${BASE_URL}/v1/rag/answer`;
// Must retrieve a context with score ≥ minScore (0.65 for nomic), otherwise generation is
// skipped (200, generationSkipped true, model null) and no fault is exercised. Pick one with
// POST /v1/knowledge-base/search (includedChunks > 0) for what the collection holds.
// Default: close to a chunk of scripts/test-qdrant-upsert.ts (the hand-written points the local
// collection holds); the outbox question of rate-limit.ts retrieves nothing (2026-12-03:
// includedChunks 0 → every healthy check failed).
const QUESTION =
  __ENV.QUESTION ||
  "How does PostgreSQL use Write-Ahead Logging (WAL) to ensure data durability?";
const BODY = JSON.stringify({ question: QUESTION });
const PARAMS = {
  headers: { "Content-Type": "application/json" },
  tags: { name: "POST /v1/rag/answer", ...LOAD_TAGS },
  timeout: CLIENT_TIMEOUT,
  // http_req_failed = not this mode's expected status (reported, not a threshold: the
  // checks are stricter). `cancel` keeps the default: every request is a client timeout.
  ...(MODE === "cancel" ? {} : { responseCallback: http.expectedStatuses(...EXPECTED_STATUSES[MODE]) }),
};

type Res = RefinedResponse<ResponseType | undefined>;

function jsonAt(res: Res, path: string): unknown {
  try {
    return res.json(path);
  } catch {
    return undefined;
  }
}

function isAnswer(res: Res): boolean {
  return (
    res.status === 200 &&
    jsonAt(res, "data.model") === "fault" &&
    jsonAt(res, "data.metadata.generationSkipped") === false
  );
}

const STORM_MIN_MS = 3 * FAULT_LATENCY_MS + STORM_BACKOFF_MS;
const STORM_MAX_MS = STORM_MIN_MS + STORM_JITTER_MAX_MS + SLACK_MS;

const MODE_CHECKS: Record<Mode, Record<string, (r: Res) => boolean>> = {
  healthy: {
    "200 from the fault client (model fault — not the stub)": (r) =>
      r.status === 200 && jsonAt(r, "data.model") === "fault",
    "context not empty (generationSkipped false)": (r) =>
      jsonAt(r, "data.metadata.generationSkipped") === false,
    "took ≥ fault latency": (r) => r.timings.duration >= FAULT_LATENCY_MS,
  },
  flaky: {
    "200 answer or 503 DEPENDENCY_UNAVAILABLE": (r) =>
      isAnswer(r) ||
      (r.status === 503 && jsonAt(r, "error.code") === "DEPENDENCY_UNAVAILABLE"),
  },
  storm: {
    "503 DEPENDENCY_UNAVAILABLE": (r) =>
      r.status === 503 && jsonAt(r, "error.code") === "DEPENDENCY_UNAVAILABLE",
    // Lower bound proves all 3 attempts and both backoffs ran; upper bound: no extra retry.
    [`took 3 attempts + backoff (${STORM_MIN_MS}..${STORM_MAX_MS} ms)`]: (r) =>
      r.timings.duration >= STORM_MIN_MS && r.timings.duration <= STORM_MAX_MS,
  },
  deadline: {
    "504 DEADLINE_EXCEEDED": (r) =>
      r.status === 504 && jsonAt(r, "error.code") === "DEADLINE_EXCEEDED",
    // Server deadline (not the fake's latency or the 60 s per-attempt timeout) ended it.
    [`ended at the deadline (${ANSWER_DEADLINE_MS}..${ANSWER_DEADLINE_MS + SLACK_MS} ms)`]: (r) =>
      r.timings.duration >= ANSWER_DEADLINE_MS - 100 &&
      r.timings.duration <= ANSWER_DEADLINE_MS + SLACK_MS,
  },
  cancel: {
    // status 0 + k6 error 1050 = request timeout: k6 closed the connection.
    "client timed out (status 0, k6 error 1050)": (r) => r.status === 0 && r.error_code === 1050,
  },
};

// P12.5: POST /v1/rag/answer needs a session (viewer+): export AUTH_EMAIL / AUTH_PASSWORD
// (lib/auth.ts). The rate-limit client bucket is per user since P12.4.
interface SetupData extends MeasuredSetupData, AuthSetupData {}

export function setup(): SetupData {
  // Readiness only: a POST would spend a rate-limit token and, in storm/deadline, take long.
  const res = http.get(`${BASE_URL}/readyz`, { tags: { name: "setup: readyz" }, timeout: "10s" });
  if (res.status !== 200) {
    throw new Error(`GET /readyz answered ${res.status}`);
  }
  console.log(
    `mode ${MODE}: ${RATE_PER_MIN}/min for ${DURATION}, fault latency ${FAULT_LATENCY_MS} ms, ` +
      `client timeout ${CLIENT_TIMEOUT}, VUs ${PRE_VUS}..${MAX_VUS}`,
  );
  return { ...login(), measuredFrom: new Date().toISOString() };
}

// Per VU (k6 module state is per VU): log the first unexpected response so a failed run
// says why — wrong API env (model "stub"), empty context (generationSkipped true), or an
// unexpected status/code. Metadata only: no answer text, no sources.
let reportedMismatch = false;

function reportMismatch(res: Res): void {
  if (reportedMismatch) return;
  reportedMismatch = true;
  console.warn(
    `unexpected response (mode ${MODE}): ` +
      JSON.stringify({
        status: res.status,
        k6ErrorCode: res.error_code,
        durationMs: Math.round(res.timings.duration),
        model: jsonAt(res, "data.model"),
        metadata: jsonAt(res, "data.metadata"),
        errorCode: jsonAt(res, "error.code"),
      }),
  );
}

export default function (data: SetupData): void {
  const res = http.post(ANSWER_URL, BODY, { ...PARAMS, headers: { ...PARAMS.headers, ...authHeaders(data) } });

  check(res, { "not rate limited (429)": (r) => r.status !== 429 }, LOAD_TAGS);
  const ok = check(res, MODE_CHECKS[MODE], LOAD_TAGS);
  expectedOutcome.add(ok, LOAD_TAGS);
  answered200.add(res.status === 200, LOAD_TAGS);
  if (!ok) reportMismatch(res);
}

export const handleSummary = writeSummary(`rag-answer-${MODE}`, {
  mode: MODE,
  ratePerMin: RATE_PER_MIN,
  duration: DURATION,
  faultLatencyMs: FAULT_LATENCY_MS,
  clientTimeout: CLIENT_TIMEOUT,
  preAllocatedVUs: PRE_VUS,
  maxVUs: MAX_VUS,
});

export function teardown(data: SetupData): void {
  logout(data);
}
