// P2: server-side numbers for a k6 run. Reads a summary written by load/k6/lib/common.ts
// (docs/perf/runs/*.json), takes its measured window (measuredFrom .. finishedAt) and asks
// Prometheus what the API, PostgreSQL and Redis did in that window. Prints a row for the
// result tables in docs/perf/baseline.md, plus the k6 vs server request counts (P2
// verification: "server-side dashboards agree with client-side results").
//
// Read-only: only GET requests to the Prometheus HTTP API. Changes nothing.
//
//   node scripts/perf-window.ts docs/perf/runs/<run>.json [<run>.json ...]
//   node scripts/perf-window.ts --dry-run docs/perf/runs/<run>.json   # print the queries only
//
// Env: PROM_URL (default http://localhost:9090), PERF_APP_SELECTOR (default
//      job="movies-api",cluster="" — the host API; the kind agent adds cluster="kind-movies"),
//      PERF_ROUTE (default /v1/movies).
//
// LAB: simplified — every value is an `increase`/`*_over_time` over the whole window,
// evaluated at finishedAt. Prometheus scrapes every 15 s, so the first and last ≤ 15 s
// are extrapolated and a 2 min run has ~8 points: fine for comparing runs, not for
// sub-second events (k6's max latency has no server-side counterpart here).

import { readFileSync } from "node:fs";

const PROM_URL = (process.env.PROM_URL ?? "http://localhost:9090").replace(/\/+$/, "");
const APP = process.env.PERF_APP_SELECTOR ?? 'job="movies-api",cluster=""';
const ROUTE = process.env.PERF_ROUTE ?? "/v1/movies";
const REQUEST_TIMEOUT_MS = 5_000;
const SCRAPE_INTERVAL_S = 15;
const LOAD = "{phase:load}";

// ---------- k6 summary ----------

interface RunSummary {
  file: string;
  scenario: string;
  label: string | null;
  params: Record<string, unknown>;
  from: Date;
  to: Date;
  k6: {
    requests: number;
    rate: number;
    p50: number | null;
    p95: number | null;
    p99: number | null;
    max: number | null;
    failedRate: number;
    dropped: number;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metricValues(metrics: Record<string, unknown>, name: string): Record<string, unknown> {
  const metric = metrics[`${name}${LOAD}`] ?? metrics[name];
  return isRecord(metric) && isRecord(metric.values) ? metric.values : {};
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseDate(value: unknown, field: string, file: string): Date {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error(`${file}: ${field} missing or not a date`);
  }
  return new Date(value);
}

function readSummary(file: string): RunSummary {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isRecord(raw) || !isRecord(raw.k6) || !isRecord(raw.k6.metrics)) {
    throw new Error(`${file}: not a k6 summary written by load/k6/lib/common.ts`);
  }
  const metrics = raw.k6.metrics;
  const duration = metricValues(metrics, "http_req_duration");
  const reqs = metricValues(metrics, "http_reqs");
  const failed = metricValues(metrics, "http_req_failed");
  const dropped = metricValues(metrics, "dropped_iterations");

  const from = parseDate(raw.measuredFrom, "measuredFrom", file);
  const to = parseDate(raw.finishedAt, "finishedAt", file);
  if (to.getTime() <= from.getTime()) {
    throw new Error(`${file}: finishedAt is not after measuredFrom`);
  }

  return {
    file,
    scenario: typeof raw.scenario === "string" ? raw.scenario : "?",
    label: typeof raw.label === "string" ? raw.label : null,
    params: isRecord(raw.params) ? raw.params : {},
    from,
    to,
    k6: {
      requests: numberOrNull(reqs.count) ?? 0,
      rate: numberOrNull(reqs.rate) ?? 0,
      p50: numberOrNull(duration.med),
      p95: numberOrNull(duration["p(95)"]),
      p99: numberOrNull(duration["p(99)"]),
      max: numberOrNull(duration.max),
      failedRate: numberOrNull(failed.rate) ?? 0,
      // Absent when k6 never dropped an iteration.
      dropped: numberOrNull(dropped.count) ?? 0,
    },
  };
}

// ---------- queries ----------

// Instant queries evaluated at the end of the window; W = window length in whole seconds.
function buildQueries(windowSeconds: number): Record<string, string> {
  const w = `${windowSeconds}s`;
  const route = `${APP},route="${ROUTE}",method="GET"`;
  const sub = `[${w}:${SCRAPE_INTERVAL_S}s]`;
  return {
    serverRequests: `sum(increase(http_requests_total{${route}}[${w}]))`,
    server5xx: `sum(increase(http_requests_total{${route},status_code=~"5.."}[${w}]))`,
    serverP99: `histogram_quantile(0.99, sum by (le) (increase(http_request_duration_seconds_bucket{${route}}[${w}])))`,
    serverLe250: `sum(increase(http_request_duration_seconds_bucket{${route},le="0.25"}[${w}])) / sum(increase(http_request_duration_seconds_count{${route}}[${w}]))`,
    cacheByResult: `sum by (result) (increase(cache_requests_total{${APP},cache="movies_list"}[${w}]))`,
    // 1.0 = one core.
    cpuAvg: `sum(increase(nodejs_process_cpu_seconds_total{${APP}}[${w}])) / ${windowSeconds}`,
    cpuPeak: `max_over_time(sum(rate(nodejs_process_cpu_seconds_total{${APP}}[1m]))${sub})`,
    eventLoopP99Max: `max(max_over_time(nodejs_nodejs_eventloop_lag_p99_seconds{${APP}}[${w}]))`,
    // p99 hides a single long pause (< 1% of the samples in a 15 s scrape); max does not.
    eventLoopMaxMax: `max(max_over_time(nodejs_nodejs_eventloop_lag_max_seconds{${APP}}[${w}]))`,
    // prom-client GC buckets: 0.001 / 0.01 / 0.1 / 1 / 2 / 5 s.
    gcSecondsByKind: `sum by (kind) (increase(nodejs_nodejs_gc_duration_seconds_sum{${APP}}[${w}]))`,
    gcOver100msByKind: `sum by (kind) (increase(nodejs_nodejs_gc_duration_seconds_count{${APP}}[${w}])) - sum by (kind) (increase(nodejs_nodejs_gc_duration_seconds_bucket{${APP},le="0.1"}[${w}]))`,
    heapUsedMax: `max(max_over_time(nodejs_nodejs_heap_size_used_bytes{${APP}}[${w}]))`,
    rssMax: `max(max_over_time(nodejs_process_resident_memory_bytes{${APP}}[${w}]))`,
    poolMaxByState: `max by (pool, state) (max_over_time(pg_pool_connections{${APP}}[${w}]))`,
    // postgres_exporter (job postgres) watches the primary only.
    pgActivityMax: `max_over_time(sum by (state) (pg_stat_activity_count{job="postgres"})${sub})`,
    redisCommandsPerSec: `sum(increase(redis_commands_processed_total{job="redis"}[${w}])) / ${windowSeconds}`,
  };
}

// ---------- Prometheus ----------

interface Sample {
  labels: Record<string, string>;
  value: number;
}

async function instantQuery(query: string, at: Date): Promise<Sample[]> {
  const url = new URL(`${PROM_URL}/api/v1/query`);
  url.searchParams.set("query", query);
  url.searchParams.set("time", (at.getTime() / 1000).toFixed(3));

  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body: unknown = await res.json().catch(() => null);
  if (!isRecord(body) || body.status !== "success") {
    const error = isRecord(body) && typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
    throw new Error(`Prometheus query failed (${error}): ${query}`);
  }
  const data = body.data;
  if (!isRecord(data) || data.resultType !== "vector" || !Array.isArray(data.result)) {
    throw new Error(`Unexpected Prometheus response for: ${query}`);
  }

  return data.result.flatMap((item): Sample[] => {
    if (!isRecord(item) || !isRecord(item.metric) || !Array.isArray(item.value)) return [];
    const value = Number(item.value[1]);
    const labels = Object.fromEntries(
      Object.entries(item.metric).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    return [{ labels, value }];
  });
}

// ---------- formatting ----------

const fmt = (value: number | null | undefined, digits = 2): string =>
  value === null || value === undefined || Number.isNaN(value) ? "—" : value.toFixed(digits);

function single(samples: Sample[]): number | null {
  // `sum(...)` over no series returns an empty vector, not 0: report "—", not a fake zero.
  return samples[0]?.value ?? null;
}

function byLabel(samples: Sample[], label: string): Record<string, number> {
  return Object.fromEntries(samples.map((s) => [s.labels[label] ?? "?", s.value]));
}

async function report(run: RunSummary, dryRun: boolean): Promise<void> {
  const windowSeconds = Math.ceil((run.to.getTime() - run.from.getTime()) / 1000);
  const queries = buildQueries(windowSeconds);
  const title = `${run.scenario}${run.label ? `-${run.label}` : ""}`;

  console.log(`\n## ${title}  (${run.file})`);
  console.log(`window ${run.from.toISOString()} .. ${run.to.toISOString()} (${windowSeconds} s)  params ${JSON.stringify(run.params)}`);
  if (windowSeconds < 4 * SCRAPE_INTERVAL_S) {
    console.log(`WARN window < ${4 * SCRAPE_INTERVAL_S} s: too few scrapes for stable server-side numbers`);
  }

  if (dryRun) {
    for (const [name, query] of Object.entries(queries)) console.log(`${name}: ${query}`);
    return;
  }

  const entries = Object.entries(queries);
  const results = await Promise.all(entries.map(([, q]) => instantQuery(q, run.to)));
  const r = Object.fromEntries(entries.map(([name], i) => [name, results[i] ?? []]));
  const get = (name: string): Sample[] => r[name] ?? [];

  const cache = byLabel(get("cacheByResult"), "result");
  const cacheTotal = Object.values(cache).reduce((a, b) => a + b, 0);
  const hitPct = cacheTotal > 0 ? ((cache.hit ?? 0) / cacheTotal) * 100 : null;

  const pool: Record<string, Record<string, number>> = {};
  for (const s of get("poolMaxByState")) {
    const name = s.labels.pool ?? "?";
    (pool[name] ??= {})[s.labels.state ?? "?"] = s.value;
  }
  const waitingMax = Object.entries(pool)
    .map(([name, states]) => `${name} ${fmt(states.waiting, 0)}`)
    .join(" / ");

  const elLag = single(get("eventLoopP99Max"));
  const rate = run.params.rate;

  // Same columns as the tables in docs/perf/baseline.md.
  console.log("\n| Rate (req/s) | Achieved | p50 ms | p95 ms | p99 ms | Failed % | Dropped | Cache hit % | API CPU | EL lag p99 | Pool waiting |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  console.log(
    `| ${typeof rate === "number" ? rate : "?"} | ${fmt(run.k6.rate)} | ${fmt(run.k6.p50)} | ${fmt(run.k6.p95)} | ` +
      `${fmt(run.k6.p99)} | ${fmt(run.k6.failedRate * 100, 3)} | ${run.k6.dropped} | ${fmt(hitPct, 2)} | ` +
      `${fmt(single(get("cpuAvg")))} avg / ${fmt(single(get("cpuPeak")))} peak | ` +
      `${elLag === null ? "—" : `${fmt(elLag * 1000, 1)} ms`} | ${waitingMax || "—"} |`,
  );

  const serverRequests = single(get("serverRequests"));
  const agreement =
    serverRequests !== null && run.k6.requests > 0
      ? `${fmt(((serverRequests - run.k6.requests) / run.k6.requests) * 100, 1)}%`
      : "—";
  const serverP99 = single(get("serverP99"));
  const rss = single(get("rssMax"));
  const pgActivity = byLabel(get("pgActivityMax"), "state");

  console.log("\nDetails (server side, whole window):");
  console.log(`- requests GET ${ROUTE}: k6 ${run.k6.requests}, server ${fmt(serverRequests, 0)} (diff ${agreement}; extrapolation at the window edges ≈ ±${fmt((SCRAPE_INTERVAL_S / windowSeconds) * 100, 0)}%)`);
  console.log(`- server 5xx ${fmt(single(get("server5xx")), 0)}; p99 ${serverP99 === null ? "—" : `${fmt(serverP99 * 1000, 1)} ms`} (interpolated inside histogram buckets 5/10/25/50/100/250 ms; ≈ 5.0 means below 5 ms); share ≤ 250 ms ${fmt((single(get("serverLe250")) ?? NaN) * 100, 3)}%`);
  console.log(`- cache movies_list: ${Object.entries(cache).map(([k, v]) => `${k} ${fmt(v, 0)}`).join(", ") || "—"}`);
  console.log(`- pg pool max: ${Object.entries(pool).map(([name, s]) => `${name} total ${fmt(s.total, 0)} idle ${fmt(s.idle, 0)} waiting ${fmt(s.waiting, 0)}`).join("; ") || "—"}`);
  console.log(`- primary pg_stat_activity max by state: ${Object.entries(pgActivity).map(([k, v]) => `${k || "(none)"} ${fmt(v, 0)}`).join(", ") || "—"}`);
  const elMax = single(get("eventLoopMaxMax"));
  const heap = single(get("heapUsedMax"));
  const gcSeconds = byLabel(get("gcSecondsByKind"), "kind");
  const gcLong = byLabel(get("gcOver100msByKind"), "kind");
  console.log(
    `- event loop lag max ${elMax === null ? "—" : `${fmt(elMax * 1000, 1)} ms`}; heap used max ${heap === null ? "—" : `${fmt(heap / 2 ** 20, 0)} MiB`}; ` +
      `GC seconds by kind: ${Object.entries(gcSeconds).map(([k, v]) => `${k} ${fmt(v, 2)}`).join(", ") || "—"}; ` +
      `GCs > 100 ms by kind: ${Object.entries(gcLong).map(([k, v]) => `${k} ${fmt(v, 0)}`).join(", ") || "—"}`,
  );
  console.log(`- redis commands/s ${fmt(single(get("redisCommandsPerSec")), 0)}; API RSS max ${rss === null ? "—" : `${fmt(rss / 2 ** 20, 0)} MiB`}; k6 max ${fmt(run.k6.max)} ms`);
}

// ---------- main ----------

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const files = args.filter((a) => a !== "--dry-run");
if (files.length === 0) {
  console.error("usage: node scripts/perf-window.ts [--dry-run] <docs/perf/runs/*.json> ...");
  process.exit(2);
}

let failed = false;
for (const file of files) {
  try {
    await report(readSummary(file), dryRun);
  } catch (error) {
    failed = true;
    console.error(`\n${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
process.exit(failed ? 1 : 0);
