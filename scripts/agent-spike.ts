// Agent spike (P8.0): does a local Ollama chat model call tools reliably, and how long does
// one turn take? Measures only the model's FIRST turn (tool choice + arguments); tools are
// declared, never executed. The numbers decide the model and the agent deadlines (P8.3).
//
// Run (owner; needs local Ollama with the chat model pulled, nothing else):
//   node --env-file-if-exists=.env scripts/agent-spike.ts --model qwen3:8b --runs 5
// Options:
//   --model <name>         Ollama chat model (default qwen3:8b)
//   --runs <n>             runs per case (default 5); run i uses seed i
//   --temperature <t>      sampling temperature (default: model default)
//   --think on|off|omit    Ollama `think` field (default omit = model default; qwen3 thinks
//                          by default — compare latency with `off`)
//   --timeout-ms <ms>      per-call timeout (default 120000; a cold model load is included in
//                          the warm-up call, which is reported separately and not scored)
//   --case <id>            run only this case (repeatable)
//   --label <text>         report name suffix (default <model>[-think-<mode>])
//
// Side effects: writes docs/eval/runs/<timestamp>-agent-spike-<label>.json. Calls only
// Ollama (OLLAMA_URL, default http://127.0.0.1:11434) — never Gemini, PG, Redis or Qdrant.
// LAB: spike — scoring is deliberately simple (first tool call only, per-case predicates);
// the real eval suite with trajectories comes in P8.5.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPORT_DIR = path.join(ROOT, "docs/eval/runs");

// --- Tools (declared to the model; same names/arguments the P8.2 registry will use) -------

const TOOL_SCHEMAS = {
  searchKnowledgeBase: z.object({
    query: z.string().min(1).max(1000).describe("Search query in natural language"),
  }),
  listMovies: z.object({
    limit: z.number().int().min(1).max(100).optional().describe("How many movies (default 20)"),
    sort: z.enum(["asc", "desc"]).optional().describe("By creation time; desc = newest first"),
  }),
  getMovie: z.object({
    id: z.uuid().describe("Movie id (UUID)"),
  }),
} as const;

type ToolName = keyof typeof TOOL_SCHEMAS;

const TOOL_DESCRIPTIONS: Readonly<Record<ToolName, string>> = {
  searchKnowledgeBase:
    "Search the technical documentation of the Movies service (architecture, messaging, " +
    "caching, tracing, RAG, runbooks). Returns relevant text passages.",
  listMovies: "List movies from the catalogue, newest first by default.",
  getMovie: "Get one movie from the catalogue by its id.",
};

const SYSTEM_PROMPT =
  "You are an assistant for the Movies service. Use the tools when the user asks about the " +
  "service's technical documentation or about the movie catalogue. Otherwise answer directly " +
  "without tools.";

export interface OllamaTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export function buildTools(): OllamaTool[] {
  return (Object.keys(TOOL_SCHEMAS) as ToolName[]).map((name) => {
    // Zod 4 adds "$schema"; the model only needs the object schema.
    const { $schema: _ignored, ...parameters } = z.toJSONSchema(TOOL_SCHEMAS[name]);
    return {
      type: "function",
      function: { name, description: TOOL_DESCRIPTIONS[name], parameters },
    };
  });
}

// --- Cases ------------------------------------------------------------------------------

const MOVIE_ID = "3f1c2b9e-8d4a-4c1e-9b7f-2a6d5e8c1f04";

export interface SpikeCase {
  id: string;
  prompt: string;
  /** null = the model should answer without a tool. */
  expectTool: ToolName | null;
  /** Extra check on schema-valid arguments; absent = any valid arguments pass. */
  argsOk?: (args: Record<string, unknown>) => boolean;
}

export const CASES: readonly SpikeCase[] = [
  {
    id: "kb-unroutable",
    prompt: "How does the outbox relay deal with messages that no queue accepts?",
    expectTool: "searchKnowledgeBase",
  },
  {
    id: "kb-ratelimit-uk",
    prompt: "Що відбувається з rate limiter, коли Redis недоступний?",
    expectTool: "searchKnowledgeBase",
  },
  {
    id: "movies-latest-3",
    prompt: "List the 3 most recently added movies.",
    expectTool: "listMovies",
    argsOk: (args) => args["limit"] === 3 && args["sort"] !== "asc",
  },
  {
    id: "movies-oldest",
    prompt: "Which movies were added first? Show me five.",
    expectTool: "listMovies",
    argsOk: (args) => args["limit"] === 5 && args["sort"] === "asc",
  },
  {
    id: "movie-by-id",
    prompt: `Show the details of movie ${MOVIE_ID}.`,
    expectTool: "getMovie",
    argsOk: (args) => args["id"] === MOVIE_ID,
  },
  { id: "no-tool-math", prompt: "What is 17 * 23?", expectTool: null },
  { id: "no-tool-greeting", prompt: "Hi! What can you help me with?", expectTool: null },
];

// --- Ollama call ------------------------------------------------------------------------

export interface ToolCall {
  name: string;
  /** Ollama native API returns an object; a string is parsed defensively. */
  arguments: unknown;
}

export interface TurnResult {
  toolCalls: ToolCall[];
  contentLength: number;
  doneReason: string | null;
  /** Nanoseconds as reported by Ollama; null when absent. */
  totalNs: number | null;
  loadNs: number | null;
  promptTokens: number | null;
  outputTokens: number | null;
  evalNs: number | null;
  /** Wall clock measured here, ms. */
  wallMs: number;
}

export interface ChatOptions {
  url: string;
  model: string;
  timeoutMs: number;
  think: "on" | "off" | "omit";
  temperature?: number;
  seed?: number;
  fetch?: typeof fetch;
}

export async function chatTurn(prompt: string, options: ChatOptions): Promise<TurnResult> {
  const fetchImpl = options.fetch ?? fetch;
  const body: Record<string, unknown> = {
    model: options.model,
    stream: false,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: prompt },
    ],
    tools: buildTools(),
    options: {
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.seed === undefined ? {} : { seed: options.seed }),
    },
  };
  if (options.think !== "omit") body["think"] = options.think === "on";

  const started = performance.now();
  const response = await fetchImpl(`${options.url.replace(/\/+$/, "")}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(options.timeoutMs),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    throw new Error(`Ollama chat failed: HTTP ${response.status} ${detail}`);
  }
  const json: unknown = await response.json();
  const wallMs = performance.now() - started;
  return parseChatResponse(json, wallMs);
}

const numberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export function parseChatResponse(json: unknown, wallMs: number): TurnResult {
  const root = (json ?? {}) as Record<string, unknown>;
  const message = (root["message"] ?? {}) as Record<string, unknown>;
  const rawCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  const toolCalls = rawCalls.map((raw: unknown): ToolCall => {
    const fn = ((raw ?? {}) as Record<string, unknown>)["function"] as
      | Record<string, unknown>
      | undefined;
    return {
      name: typeof fn?.["name"] === "string" ? fn["name"] : "",
      arguments: fn?.["arguments"],
    };
  });
  const content = typeof message["content"] === "string" ? message["content"] : "";
  return {
    toolCalls,
    contentLength: content.length,
    doneReason: typeof root["done_reason"] === "string" ? root["done_reason"] : null,
    totalNs: numberOrNull(root["total_duration"]),
    loadNs: numberOrNull(root["load_duration"]),
    promptTokens: numberOrNull(root["prompt_eval_count"]),
    outputTokens: numberOrNull(root["eval_count"]),
    evalNs: numberOrNull(root["eval_duration"]),
    wallMs,
  };
}

// --- Scoring ----------------------------------------------------------------------------

export type Outcome =
  | "correct" // expected tool, schema-valid args, case predicate holds (or no tool expected and none called)
  | "wrong_args" // expected tool, args valid by schema but the case predicate fails
  | "invalid_args" // expected tool, args fail the schema (or unparseable)
  | "wrong_tool" // a different (or unknown) tool
  | "missed_tool" // tool expected, the model answered directly
  | "unneeded_tool" // no tool expected, the model called one
  | "error"; // HTTP error, timeout, unparseable response

export function parseArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function scoreTurn(testCase: SpikeCase, turn: TurnResult): Outcome {
  const first = turn.toolCalls[0];
  if (testCase.expectTool === null) return first ? "unneeded_tool" : "correct";
  if (!first) return "missed_tool";
  if (first.name !== testCase.expectTool) return "wrong_tool";

  const parsed = TOOL_SCHEMAS[testCase.expectTool].safeParse(parseArguments(first.arguments));
  if (!parsed.success) return "invalid_args";
  if (testCase.argsOk && !testCase.argsOk(parsed.data as Record<string, unknown>)) {
    return "wrong_args";
  }
  return "correct";
}

// --- Report -----------------------------------------------------------------------------

export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? null;
}

interface RunRecord {
  caseId: string;
  run: number;
  outcome: Outcome;
  toolCalls: { name: string; arguments: unknown }[];
  error?: string;
  turn?: Omit<TurnResult, "toolCalls">;
}

const OUTCOMES: readonly Outcome[] = [
  "correct",
  "wrong_args",
  "invalid_args",
  "wrong_tool",
  "missed_tool",
  "unneeded_tool",
  "error",
];

function countOutcomes(records: readonly RunRecord[]): Record<Outcome, number> {
  const counts = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
  for (const record of records) counts[record.outcome] += 1;
  return counts;
}

const ms = (ns: number | null): number | null => (ns === null ? null : Math.round(ns / 1e6));

// --- Main -------------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      model: { type: "string", default: "qwen3:8b" },
      runs: { type: "string", default: "5" },
      temperature: { type: "string" },
      think: { type: "string", default: "omit" },
      "timeout-ms": { type: "string", default: "120000" },
      case: { type: "string", multiple: true },
      label: { type: "string" },
    },
  });

  const runs = Number(values.runs);
  const timeoutMs = Number(values["timeout-ms"]);
  const temperature = values.temperature === undefined ? undefined : Number(values.temperature);
  const think = values.think;
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("--timeout-ms must be > 0");
  if (temperature !== undefined && !(temperature >= 0)) throw new Error("--temperature must be >= 0");
  if (think !== "on" && think !== "off" && think !== "omit") {
    throw new Error("--think must be on, off or omit");
  }

  const selected = values.case?.length
    ? CASES.filter((c) => values.case?.includes(c.id))
    : CASES;
  if (selected.length === 0) throw new Error(`No case matches ${values.case?.join(", ")}`);

  const base: ChatOptions = {
    url: process.env["OLLAMA_URL"] ?? "http://127.0.0.1:11434",
    model: values.model,
    timeoutMs,
    think,
    ...(temperature === undefined ? {} : { temperature }),
  };

  // Warm-up: loads the model; its latency is the cold start, not a turn.
  console.log(`Warm-up (${base.model}, think=${think})…`);
  const warm = await chatTurn("Reply with OK.", base);
  console.log(`  cold start: wall ${Math.round(warm.wallMs)} ms, load ${ms(warm.loadNs)} ms`);

  const records: RunRecord[] = [];
  for (const testCase of selected) {
    for (let run = 0; run < runs; run += 1) {
      try {
        const turn = await chatTurn(testCase.prompt, { ...base, seed: run });
        const { toolCalls, ...rest } = turn;
        records.push({
          caseId: testCase.id,
          run,
          outcome: scoreTurn(testCase, turn),
          toolCalls: toolCalls.map((c) => ({ name: c.name, arguments: parseArguments(c.arguments) })),
          turn: rest,
        });
      } catch (error: unknown) {
        records.push({
          caseId: testCase.id,
          run,
          outcome: "error",
          toolCalls: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const last = records.at(-1);
      process.stdout.write(`  ${testCase.id} #${run}: ${last?.outcome}\n`);
    }
  }

  const perCase = selected.map((c) => {
    const own = records.filter((r) => r.caseId === c.id);
    return { caseId: c.id, expectTool: c.expectTool, outcomes: countOutcomes(own) };
  });
  const turns = records.flatMap((r) => (r.turn ? [r.turn] : []));
  const sortedWall = turns.map((t) => t.wallMs).sort((a, b) => a - b);
  const multiCalls = records.filter((r) => r.toolCalls.length > 1).length;
  const tokensPerSecond = turns
    .filter((t) => t.outputTokens !== null && t.evalNs)
    .map((t) => (t.outputTokens ?? 0) / ((t.evalNs ?? 1) / 1e9))
    .sort((a, b) => a - b);

  const totals = countOutcomes(records);
  const summary = {
    runs: records.length,
    outcomes: totals,
    correctRate: records.length ? totals.correct / records.length : 0,
    multipleToolCalls: multiCalls,
    wallMs: {
      p50: percentile(sortedWall, 50),
      p95: percentile(sortedWall, 95),
      max: sortedWall.at(-1) ?? null,
    },
    outputTokensPerSecondP50: percentile(tokensPerSecond, 50),
    promptTokensMax: Math.max(0, ...turns.map((t) => t.promptTokens ?? 0)),
    outputTokensMax: Math.max(0, ...turns.map((t) => t.outputTokens ?? 0)),
  };

  console.log("\nPer case (correct / runs):");
  for (const row of perCase) {
    const failures = OUTCOMES.filter((o) => o !== "correct" && row.outcomes[o] > 0)
      .map((o) => `${o} ${row.outcomes[o]}`)
      .join(", ");
    console.log(`  ${row.caseId.padEnd(18)} ${row.outcomes.correct}/${runs}${failures ? `  (${failures})` : ""}`);
  }
  console.log(
    `\nTotal correct ${totals.correct}/${records.length} (${(summary.correctRate * 100).toFixed(1)}%), ` +
      `multiple tool calls ${multiCalls}`,
  );
  console.log(
    `Turn wall ms: p50 ${round(summary.wallMs.p50)}, p95 ${round(summary.wallMs.p95)}, ` +
      `max ${round(summary.wallMs.max)}; output tok/s p50 ${round(summary.outputTokensPerSecondP50)}; ` +
      `max prompt/output tokens ${summary.promptTokensMax}/${summary.outputTokensMax}`,
  );

  const label = values.label ?? `${base.model.replace(/[^\w.-]+/g, "_")}${think === "omit" ? "" : `-think-${think}`}`;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(REPORT_DIR, `${stamp}-agent-spike-${label}.json`);
  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify(
      {
        kind: "agent-spike",
        createdAt: new Date().toISOString(),
        model: base.model,
        think,
        temperature: temperature ?? "model default",
        runsPerCase: runs,
        timeoutMs,
        coldStart: { wallMs: Math.round(warm.wallMs), loadMs: ms(warm.loadNs) },
        summary,
        perCase,
        records,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\nReport: ${path.relative(ROOT, file)}`);
}

function round(value: number | null): string {
  return value === null ? "n/a" : String(Math.round(value));
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
