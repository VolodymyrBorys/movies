// P4.1 (= P2.5) — miss storm after a list version bump.
//
// readers: constant arrival rate RATE over HOT_KEYS cached first pages (limit = 20..20+K-1,
//   sort=desc → K distinct cache keys, RATE/K req/s each).
// writer:  one PATCH of movie A every BUMP_EVERY seconds (status unchanged → version +1).
//   Each write bumps `movies:list:version` twice: immediately in the request, and again when
//   the in-process outbox worker (poll 1 s, server.ts) processes the row → 2 versions per write.
//   BUMP_EVERY=0 → no writer (baseline run with the same reads).
//
//   k6 run -e RATE=400 -e HOT_KEYS=5 -e BUMP_EVERY=10 -e DURATION=3m -e RUN_LABEL=b400 \
//     load/k6/version-bump.ts
//
// P12.5: the PATCH needs an ADMIN session — export AUTH_EMAIL / AUTH_PASSWORD (lib/auth.ts).
// Since P12.4 each PATCH also does one session lookup on the primary (not on the read path).
//
// Reads are tagged bump_window=post (first POST_WINDOW_MS after each scheduled PATCH: both bumps
// land there) or steady; the summary keeps a latency submetric per window.
//
// Server side (Prometheus, window from the summary): every miss is one PostgreSQL query.
//   misses   = sum(increase(cache_requests_total{job="movies-api",cache="movies_list",result="miss"}[W]))
//   ideal    ≈ versions × HOT_KEYS + TTL expiries (each key expires every 60–75 s)
//   versions ≈ 2 × writes (check: the immediate bump can fail only if Redis fails)
//   duplicates per key per version = (misses − ideal) / (versions × HOT_KEYS)
//
// Prediction (before the first run): a duplicate miss happens when a request arrives while the
// first miss for the same key is still between its GET and its SET: duplicates per key per
// version ≈ per-key rate × (Redis GET + PG keyset query + SET) ≈ 80 req/s × ~3 ms ≈ 0.25.
// At 400 req/s, 5 keys, 1 write / 10 s → ~2 × 5 × 1.25 ≈ 12 PG queries per write instead of 10:
// the storm is SMALL because the query is fast. It grows linearly with per-key rate × PG
// latency: 1600 req/s on one key with a 200 ms PG query → ~320 concurrent misses per version.
// post-window p99 ≈ steady p99 + a few ms (only the misses pay the PG round trip).

import http from "k6/http";
import { authHeaders, login, logout, type AuthSetupData } from "./lib/auth.ts";
import { check } from "k6";
import exec from "k6/execution";
import type { Options } from "k6/options";
import {
  BASE_URL,
  envDuration,
  envInt,
  LOAD_TAGS,
  type MeasuredSetupData,
  SLO_THRESHOLDS,
  SUMMARY_TREND_STATS,
  writeSummary,
} from "./lib/common.ts";

const RATE = envInt("RATE", 400);
const HOT_KEYS = envInt("HOT_KEYS", 5);
// Not envInt: 0 (no writer) is a valid value here, envInt accepts positive integers only.
const BUMP_EVERY = (() => {
  const raw = __ENV.BUMP_EVERY;
  if (raw === undefined || raw === "") return 10;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`BUMP_EVERY must be a non-negative integer, got "${raw}"`);
  }
  return value;
})();
const POST_WINDOW_MS = envInt("POST_WINDOW_MS", 2000);
const DURATION = envDuration("DURATION", "3m");
const PRE_VUS = envInt("PRE_VUS", Math.max(10, Math.ceil(RATE / 10)));
const MAX_VUS = envInt("MAX_VUS", Math.max(50, RATE));

if (HOT_KEYS < 1 || HOT_KEYS > 80) {
  throw new Error("HOT_KEYS must be in 1..80 (limit = 20..20+HOT_KEYS-1 must stay ≤ 100)");
}
if (BUMP_EVERY !== 0 && POST_WINDOW_MS >= BUMP_EVERY * 1000) {
  throw new Error("POST_WINDOW_MS must be shorter than BUMP_EVERY");
}

const scenarios: NonNullable<Options["scenarios"]> = {
  readers: {
    executor: "constant-arrival-rate",
    exec: "read",
    rate: RATE,
    timeUnit: "1s",
    duration: DURATION,
    preAllocatedVUs: PRE_VUS,
    maxVUs: MAX_VUS,
  },
};
if (BUMP_EVERY > 0) {
  scenarios.writer = {
    executor: "constant-arrival-rate",
    exec: "bump",
    rate: 1,
    timeUnit: `${BUMP_EVERY}s`,
    duration: DURATION,
    preAllocatedVUs: 1,
    maxVUs: 2,
  };
}

export const options: Options = {
  scenarios,
  thresholds: {
    ...SLO_THRESHOLDS,
    // Declared only to get per-window latency submetrics in the summary (always pass).
    "http_req_duration{bump_window:post}": ["max>=0"],
    "http_req_duration{bump_window:steady}": ["max>=0"],
    "http_req_failed{name:PATCH bump}": ["rate<0.01"],
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
};

interface SetupData extends MeasuredSetupData, AuthSetupData {
  movieId: string;
  status: string;
}

const listUrl = (limit: number) => `${BASE_URL}/v1/movies?limit=${limit}&sort=desc`;

export function setup(): SetupData {
  const first = http.get(listUrl(20), { tags: { name: "setup" }, timeout: "10s" });
  if (first.status !== 200) throw new Error(`setup list answered ${first.status}`);
  const rows = first.json("data") as Array<{ id: string; status: string }> | undefined;
  const movie = rows?.[0];
  if (movie === undefined) throw new Error("setup: empty movie list");
  // Warm every hot key so the run starts on the cached path (not measured).
  for (let k = 0; k < HOT_KEYS; k++) {
    http.get(listUrl(20 + k), { tags: { name: "setup" }, timeout: "10s" });
  }
  const auth = login();
  return { measuredFrom: new Date().toISOString(), movieId: movie.id, status: movie.status, ...auth };
}

function bumpWindow(): "post" | "steady" {
  if (BUMP_EVERY === 0) return "steady";
  const sinceStart = Date.now() - exec.scenario.startTime;
  return sinceStart % (BUMP_EVERY * 1000) < POST_WINDOW_MS ? "post" : "steady";
}

export function read(): void {
  const k = exec.scenario.iterationInTest % HOT_KEYS;
  const res = http.get(listUrl(20 + k), {
    tags: { name: "GET /v1/movies", bump_window: bumpWindow(), ...LOAD_TAGS },
    timeout: "10s",
  });
  check(res, { "list 200": (r) => r.status === 200 });
}

export function bump(data: SetupData): void {
  const res = http.patch(
    `${BASE_URL}/v1/movies/${data.movieId}`,
    JSON.stringify({ status: data.status }),
    { headers: { "content-type": "application/json", ...authHeaders(data) }, tags: { name: "PATCH bump" }, timeout: "10s" },
  );
  check(res, { "patch 200": (r) => r.status === 200 });
}

export function teardown(data: SetupData): void {
  logout(data);
}

export const handleSummary = writeSummary("version-bump", {
  rate: RATE,
  hotKeys: HOT_KEYS,
  bumpEvery: BUMP_EVERY,
  postWindowMs: POST_WINDOW_MS,
  duration: DURATION,
  preAllocatedVUs: PRE_VUS,
  maxVUs: MAX_VUS,
});
