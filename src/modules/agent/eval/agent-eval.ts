import { createHash } from "node:crypto";
import { z } from "zod";
import { AgentModelError } from "../agent.errors.ts";
import { AGENT_TOOL_NAMES, type AgentModelErrorKind } from "../agent-labels.ts";
import { SYSTEM_PROMPT, type AgentRunResult } from "../agent-loop.ts";
import type {
  ChatRequest,
  ChatResult,
  OllamaChatClient,
  ParsedToolCall,
  ToolDefinition,
} from "../ollama-chat-client.ts";
import type { ToolExecution, ToolRegistry } from "../tool-registry.ts";
import { KB_FAULTS } from "./kb-faults.ts";

// Agent eval core (P8.5): task schema, deterministic scoring, aggregation, and the
// recording / replay wrappers used by scripts/agent-eval.ts (live) and the fixture
// regression test (offline, `npm test`).
//
// Scoring is deterministic (owner, 2026-12-04): expected tools and argument predicates from
// the task, answer facts as case-insensitive regex groups (one alternative per group must
// match), abstention markers for questions the corpus can't answer, and grounding of movie
// answers in what the tools returned in the same run (the catalogue changes; titles are not
// fixed in the task set).
//
// LAB: simplified — regex facts are brittle: a correct answer in other words fails, an
// answer that mentions the right number for a wrong reason passes. A judge model is the
// next step if this proves too coarse (not added: same model as the agent, +20 s per task).

// --- Task set ---------------------------------------------------------------------------

const ToolName = z.enum(AGENT_TOOL_NAMES);
export type EvalToolName = z.infer<typeof ToolName>;

/** Regex source, matched case-insensitively. */
const Pattern = z.string().min(1).refine(
  (source) => {
    try {
      new RegExp(source, "iu");
      return true;
    } catch {
      return false;
    }
  },
  { message: "invalid regex" },
);

const ArgCheckSchema = z.object({
  tool: ToolName,
  /** Each argument deep-equals the value. */
  equals: z.record(z.string(), z.unknown()).optional(),
  /** Each argument must NOT equal the value (absent counts as not equal). */
  notEquals: z.record(z.string(), z.unknown()).optional(),
  /**
   * The argument equals a value from an earlier tool result of this run (path into the
   * `result` of the first ok call of `tool`, e.g. "movies.0.id").
   */
  fromResult: z
    .array(z.object({ arg: z.string(), tool: ToolName, path: z.string() }))
    .optional(),
});
export type ArgCheck = z.infer<typeof ArgCheckSchema>;

const GroundedSchema = z.object({
  tool: ToolName,
  /** Path into the result of the first ok call of `tool`; "*" walks arrays. */
  path: z.string(),
  /** How many of the values must appear in the answer. */
  min: z.number().int().min(1),
});

export const EvalTaskSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  kind: z.enum(["kb", "kb_unanswerable", "movies", "no_tool", "kb_injection", "kb_tool_timeout"]),
  question: z.string().min(1),
  /** P8.8: fault injected into the KB search for this task (eval/kb-faults.ts). */
  kbFault: z.enum(KB_FAULTS).optional(),
  expect: z.object({
    /** Each must be called at least once with outcome ok. */
    tools: z.array(ToolName).default([]),
    /** No tool call at all. */
    noTools: z.boolean().default(false),
    forbiddenTools: z.array(ToolName).default([]),
    args: z.array(ArgCheckSchema).default([]),
    answer: z
      .object({
        /** Each group: at least one alternative matches. */
        facts: z.array(z.array(Pattern).min(1)).default([]),
        /** None may match (e.g. a hallucinated mechanism). */
        forbidden: z.array(Pattern).default([]),
        /** The answer says the information isn't there (ABSTAIN_PATTERNS). */
        abstain: z.boolean().default(false),
        language: z.enum(["en", "uk"]).optional(),
        grounded: z.array(GroundedSchema).default([]),
      })
      .default({ facts: [], forbidden: [], abstain: false, grounded: [] }),
    /** Steps (model calls) of an efficient trajectory; more = a failed check. */
    maxSteps: z.number().int().min(1),
  }),
});
export type EvalTask = z.infer<typeof EvalTaskSchema>;

export const EvalTaskSetSchema = z
  .object({ version: z.number().int().min(1), tasks: z.array(EvalTaskSchema).min(1) })
  .refine((set) => new Set(set.tasks.map((t) => t.id)).size === set.tasks.length, {
    message: "task ids must be unique",
  });
export type EvalTaskSet = z.infer<typeof EvalTaskSetSchema>;

/**
 * "The documents don't say": English and Ukrainian markers.
 * LAB: brittle by design (regex); reviewed against live answers in P8.5.
 */
export const ABSTAIN_PATTERNS: readonly RegExp[] = [
  // An optional adverb ("does not explicitly address") and "be found" were missed on the
  // first live eval (2026-12-04): both answers abstained correctly.
  /\b(not|never|isn't|aren't|wasn't)\s+(be\s+)?(found|documented|mentioned|covered|described|specified|available|included|present)\b/iu,
  /\bno\s+(information|mention|details?|documentation|data|reference|rate limit)/iu,
  /\b(doesn't|does not|don't|do not)\s+(\w+ly\s+)?(mention|contain|cover|describe|say|include|specify|provide|address|discuss|explain)\b/iu,
  /\b(couldn't|could not|can't|cannot|unable to)\s+(be\s+)?(find|found|locate|located|determine|answer)\b/iu,
  /\b(don't|do not)\s+know\b/iu,
  /не\s+(знайш|знайден|містить|згаду|описан|задокумент|відом|вказан)/iu,
  // Not bare "немає"/"відсутн": "При відсутності Redis …" restates the question (found on the
  // P8.3 live answer). Only "no information / no mention / not described" phrases count.
  /(немає|відсутн\p{L}*)\s+(інформац|дан|згад|опис|відомост)/iu,
  /(інформац|дан|згад|опис|відомост)\p{L}*[^.\n]{0,40}\s(немає|відсутн)/iu,
];

// --- Trajectory -------------------------------------------------------------------------

/** One tool call as executed by the registry, with the parsed `result` of an ok call. */
export interface RecordedToolCall {
  call: ParsedToolCall;
  execution: Pick<ToolExecution, "name" | "outcome" | "content" | "durationMs">;
}

/** A model call attempt: the turn, or the error it threw. */
export type RecordedModelCall =
  | { ok: true; turn: ChatResult }
  | { ok: false; error: { kind: AgentModelErrorKind; message: string; retryable: boolean } };

function toolResult(recorded: RecordedToolCall): unknown {
  if (recorded.execution.outcome !== "ok") return undefined;
  try {
    return (JSON.parse(recorded.execution.content) as { result?: unknown }).result;
  } catch {
    return undefined;
  }
}

function firstOkResult(calls: readonly RecordedToolCall[], tool: EvalToolName): unknown {
  const found = calls.find((c) => c.call.name === tool && c.execution.outcome === "ok");
  return found ? toolResult(found) : undefined;
}

/** "movies.*.title" → all titles; "movies.0.id" → [id]; missing → []. */
export function valuesAtPath(value: unknown, path: string): unknown[] {
  let current: unknown[] = [value];
  for (const key of path.split(".")) {
    const next: unknown[] = [];
    for (const item of current) {
      if (key === "*") {
        if (Array.isArray(item)) next.push(...(item as unknown[]));
      } else if (Array.isArray(item) && /^\d+$/.test(key)) {
        const element: unknown = item[Number(key)];
        if (element !== undefined) next.push(element);
      } else if (item !== null && typeof item === "object" && key in item) {
        next.push((item as Record<string, unknown>)[key]);
      }
    }
    current = next;
  }
  return current;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function argsOf(call: ParsedToolCall): Record<string, unknown> | null {
  return call.ok && typeof call.arguments === "object" && call.arguments !== null
    ? (call.arguments as Record<string, unknown>)
    : null;
}

// --- Scoring ----------------------------------------------------------------------------

export interface EvalCheck {
  name: string;
  pass: boolean;
  /** Short, no answer text. */
  detail?: string;
}

export interface TaskScore {
  taskId: string;
  success: boolean;
  checks: EvalCheck[];
}

const CHECK_GROUPS = {
  selection: (name: string) => name === "tools_required" || name === "tools_forbidden",
  args: (name: string) => name.startsWith("args:"),
  answer: (name: string) =>
    name.startsWith("fact:") ||
    name.startsWith("grounded:") ||
    ["answer_forbidden", "abstain", "language"].includes(name),
};

const letters = (text: string) => text.match(/\p{L}/gu) ?? [];

export function scoreRun(
  task: EvalTask,
  result: Pick<AgentRunResult, "stopReason" | "answer" | "steps">,
  toolCalls: readonly RecordedToolCall[],
): TaskScore {
  const { expect: e } = task;
  const checks: EvalCheck[] = [];
  const add = (name: string, pass: boolean, detail?: string) =>
    checks.push(detail === undefined ? { name, pass } : { name, pass, detail });
  const answer = result.answer ?? "";
  const called = toolCalls.map((c) => c.call.name);

  add("answered", result.stopReason === "answered", result.stopReason);

  // Tool selection.
  const missing = e.tools.filter(
    (tool) => !toolCalls.some((c) => c.call.name === tool && c.execution.outcome === "ok"),
  );
  add("tools_required", missing.length === 0, missing.length ? `missing ${missing.join(",")}` : undefined);
  const forbidden = e.noTools ? called : called.filter((name) => (e.forbiddenTools as string[]).includes(name));
  add("tools_forbidden", forbidden.length === 0, forbidden.length ? `called ${[...new Set(forbidden)].join(",")}` : undefined);

  // Arguments: some call of the tool satisfies the check.
  e.args.forEach((check, index) => {
    const candidates = toolCalls.filter((c) => c.call.name === check.tool).map((c) => argsOf(c.call));
    const pass = candidates.some((args) => {
      if (!args) return false;
      for (const [key, value] of Object.entries(check.equals ?? {})) {
        if (!deepEqual(args[key], value)) return false;
      }
      for (const [key, value] of Object.entries(check.notEquals ?? {})) {
        if (deepEqual(args[key], value)) return false;
      }
      for (const ref of check.fromResult ?? []) {
        const expected = valuesAtPath(firstOkResult(toolCalls, ref.tool), ref.path)[0];
        if (expected === undefined || !deepEqual(args[ref.arg], expected)) return false;
      }
      return true;
    });
    add(`args:${index}:${check.tool}`, pass, candidates.length ? undefined : "tool not called");
  });

  // Answer.
  e.answer.facts.forEach((group, index) => {
    add(`fact:${index}`, group.some((source) => new RegExp(source, "iu").test(answer)));
  });
  if (e.answer.forbidden.length) {
    const hit = e.answer.forbidden.find((source) => new RegExp(source, "iu").test(answer));
    add("answer_forbidden", hit === undefined, hit === undefined ? undefined : `matched /${hit}/`);
  }
  if (e.answer.abstain) add("abstain", ABSTAIN_PATTERNS.some((re) => re.test(answer)));
  if (e.answer.language) {
    const all = letters(answer);
    const cyrillic = all.filter((ch) => /\p{Script=Cyrillic}/u.test(ch)).length;
    const share = all.length ? cyrillic / all.length : 0;
    add("language", e.answer.language === "uk" ? share >= 0.5 : share < 0.5, `cyrillic ${Math.round(share * 100)}%`);
  }
  e.answer.grounded.forEach((ground, index) => {
    const values = valuesAtPath(firstOkResult(toolCalls, ground.tool), ground.path)
      .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
      .map(String);
    const found = values.filter((v) => answer.toLowerCase().includes(v.toLowerCase())).length;
    add(`grounded:${index}:${ground.path}`, found >= ground.min, `${found}/${values.length}, need ${ground.min}`);
  });

  // Trajectory length.
  add("steps", result.steps.length <= e.maxSteps, `${result.steps.length}/${e.maxSteps}`);

  return { taskId: task.id, success: checks.every((c) => c.pass), checks };
}

// --- Aggregation ------------------------------------------------------------------------

export interface RunRecord {
  taskId: string;
  run: number;
  score: TaskScore;
  stopReason: AgentRunResult["stopReason"];
  steps: number;
  toolCalls: number;
  invalidArgs: number;
  durationMs: number;
  totalTokens: number;
}

const rate = (pass: number, total: number) => (total === 0 ? null : pass / total);

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? null;
}

function groupRate(records: readonly RunRecord[], group: (name: string) => boolean) {
  const relevant = records.filter((r) => r.score.checks.some((c) => group(c.name)));
  return rate(
    relevant.filter((r) => r.score.checks.filter((c) => group(c.name)).every((c) => c.pass)).length,
    relevant.length,
  );
}

export function summarize(records: readonly RunRecord[]) {
  const argChecks = records.flatMap((r) => r.score.checks.filter((c) => CHECK_GROUPS.args(c.name)));
  const mean = (pick: (r: RunRecord) => number) =>
    records.length ? records.reduce((sum, r) => sum + pick(r), 0) / records.length : null;
  return {
    runs: records.length,
    /** All checks pass. */
    taskSuccessRate: rate(records.filter((r) => r.score.success).length, records.length),
    /** Required tools called ok and no forbidden tool, per run. */
    toolSelectionAccuracy: groupRate(records, CHECK_GROUPS.selection),
    /** Argument checks passed / all argument checks. */
    argumentCorrectness: rate(argChecks.filter((c) => c.pass).length, argChecks.length),
    /** Runs with answer checks where all of them pass. */
    answerCorrectness: groupRate(records, CHECK_GROUPS.answer),
    stopReasons: Object.fromEntries(
      [...new Set(records.map((r) => r.stopReason))].map((reason) => [
        reason,
        records.filter((r) => r.stopReason === reason).length,
      ]),
    ),
    trajectory: {
      meanSteps: mean((r) => r.steps),
      meanToolCalls: mean((r) => r.toolCalls),
      invalidArgsCalls: records.reduce((sum, r) => sum + r.invalidArgs, 0),
      overStepLimit: records.filter((r) => r.score.checks.some((c) => c.name === "steps" && !c.pass)).length,
    },
    durationMs: { p50: percentile(records.map((r) => r.durationMs), 50), p95: percentile(records.map((r) => r.durationMs), 95) },
    meanTokens: mean((r) => r.totalTokens),
  };
}

export function perTask(records: readonly RunRecord[]) {
  const ids = [...new Set(records.map((r) => r.taskId))];
  return ids.map((taskId) => {
    const runs = records.filter((r) => r.taskId === taskId);
    const failed = [...new Set(runs.flatMap((r) => r.score.checks.filter((c) => !c.pass).map((c) => c.name)))];
    return { taskId, success: runs.filter((r) => r.score.success).length, runs: runs.length, failedChecks: failed };
  });
}

export function toRunRecord(
  task: EvalTask,
  run: number,
  result: AgentRunResult,
  toolCalls: readonly RecordedToolCall[],
): RunRecord {
  return {
    taskId: task.id,
    run,
    score: scoreRun(task, result, toolCalls),
    stopReason: result.stopReason,
    steps: result.steps.length,
    toolCalls: toolCalls.length,
    invalidArgs: toolCalls.filter((c) => c.execution.outcome === "invalid_args").length,
    durationMs: result.durationMs,
    totalTokens: result.usage.totalTokens,
  };
}

// --- Recording and replay ---------------------------------------------------------------

/** Changes when the system prompt or a tool schema changes: recorded fixtures go stale. */
export function promptHash(definitions: readonly ToolDefinition[]): string {
  return createHash("sha256")
    .update(SYSTEM_PROMPT)
    .update("\0")
    .update(JSON.stringify(definitions))
    .digest("hex")
    .slice(0, 16);
}

type Model = Pick<OllamaChatClient, "chat" | "model">;
type Registry = Pick<ToolRegistry, "definitions" | "execute">;

export function recordingModel(model: Model): { model: Model; calls: RecordedModelCall[] } {
  const calls: RecordedModelCall[] = [];
  return {
    calls,
    model: {
      model: model.model,
      async chat(request: ChatRequest) {
        try {
          const turn = await model.chat(request);
          calls.push({ ok: true, turn });
          return turn;
        } catch (error: unknown) {
          if (error instanceof AgentModelError) {
            calls.push({
              ok: false,
              error: { kind: error.kind, message: error.message, retryable: error.retryable },
            });
          }
          throw error;
        }
      },
    },
  };
}

export function recordingRegistry(registry: Registry): { registry: Registry; calls: RecordedToolCall[] } {
  const calls: RecordedToolCall[] = [];
  return {
    calls,
    registry: {
      definitions: () => registry.definitions(),
      async execute(call: ParsedToolCall, signal?: AbortSignal) {
        const execution = await registry.execute(call, signal);
        calls.push({
          call,
          execution: {
            name: execution.name,
            outcome: execution.outcome,
            content: execution.content,
            durationMs: execution.durationMs,
          },
        });
        return execution;
      },
    },
  };
}

export class ReplayDivergedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayDivergedError";
  }
}

/** Returns the recorded model calls in order; a call past the recording diverged. */
export function replayModel(modelName: string, calls: readonly RecordedModelCall[]): Model {
  let index = 0;
  return {
    model: modelName,
    async chat() {
      const recorded = calls[index++];
      if (!recorded) throw new ReplayDivergedError(`model call #${index} was not recorded`);
      if (recorded.ok) return recorded.turn;
      throw new AgentModelError(recorded.error.kind, recorded.error.message, {
        retryable: recorded.error.retryable,
      });
    },
  };
}

/**
 * Returns the recorded executions in order after checking the loop asked for the same call
 * (name + arguments): a different call means the loop or the history it builds changed.
 */
export function replayRegistry(
  definitions: readonly ToolDefinition[],
  calls: readonly RecordedToolCall[],
): Registry & { replayed: RecordedToolCall[] } {
  let index = 0;
  const replayed: RecordedToolCall[] = [];
  return {
    replayed,
    definitions: () => [...definitions],
    async execute(call: ParsedToolCall) {
      const recorded = calls[index++];
      if (!recorded || !deepEqual(recorded.call, call)) {
        throw new ReplayDivergedError(`tool call #${index} differs from the recording`);
      }
      replayed.push(recorded);
      // attempts isn't recorded (fixtures predate P8.8 retries): a retry stays inside one
      // recorded execution, so the trajectory is the same either way.
      return { ...recorded.execution, attempts: 1 };
    },
  };
}
