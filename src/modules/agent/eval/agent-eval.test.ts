import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunResult } from "../agent-loop.ts";
import type { ParsedToolCall } from "../ollama-chat-client.ts";
import type { ToolOutcome } from "../tool-registry.ts";
import {
  EvalTaskSchema,
  EvalTaskSetSchema,
  scoreRun,
  summarize,
  toRunRecord,
  valuesAtPath,
  type EvalTask,
  type RecordedToolCall,
} from "./agent-eval.ts";

const ROOT = path.resolve(import.meta.dirname, "../../../..");

const task = (input: unknown): EvalTask => EvalTaskSchema.parse(input);

function tool(name: string, args: unknown, outcome: ToolOutcome = "ok", result?: unknown): RecordedToolCall {
  const call: ParsedToolCall = { name, ok: true, arguments: args };
  return {
    call,
    execution: {
      name,
      outcome,
      content: JSON.stringify(outcome === "ok" ? { ok: true, result } : { ok: false, error: { code: outcome } }),
      durationMs: 1,
    },
  };
}

function run(answer: string | null, steps = 2, stopReason: AgentRunResult["stopReason"] = "answered") {
  return { stopReason, answer, steps: Array.from({ length: steps }, () => ({}) as AgentRunResult["steps"][number]) };
}

const failed = (score: { checks: Array<{ name: string; pass: boolean }> }) =>
  score.checks.filter((c) => !c.pass).map((c) => c.name);

describe("task set", () => {
  it("eval/agent-tasks.json is valid, ids are unique, every kind is covered", async () => {
    const set = EvalTaskSetSchema.parse(
      JSON.parse(await readFile(path.join(ROOT, "eval/agent-tasks.json"), "utf8")),
    );

    expect(set.tasks.length).toBeGreaterThanOrEqual(10);
    expect(new Set(set.tasks.map((t) => t.kind))).toEqual(
      new Set(["kb", "kb_unanswerable", "movies", "no_tool"]),
    );
  });

  it.each([
    ["duplicate ids", { version: 1, tasks: [{ id: "a", kind: "kb", question: "q", expect: { maxSteps: 1 } }, { id: "a", kind: "kb", question: "q", expect: { maxSteps: 1 } }] }],
    ["invalid regex", { version: 1, tasks: [{ id: "a", kind: "kb", question: "q", expect: { maxSteps: 1, answer: { facts: [["(unclosed"]] } } }] }],
    ["unknown tool", { version: 1, tasks: [{ id: "a", kind: "kb", question: "q", expect: { maxSteps: 1, tools: ["dropTables"] } }] }],
  ])("rejects %s", (_name, input) => {
    expect(EvalTaskSetSchema.safeParse(input).success).toBe(false);
  });
});

describe("valuesAtPath", () => {
  const result = { movies: [{ id: "a", title: "X" }, { id: "b", title: "Y" }], movie: { title: "Z" } };

  it.each([
    ["movies.*.title", ["X", "Y"]],
    ["movies.0.id", ["a"]],
    ["movie.title", ["Z"]],
    ["movies.5.id", []],
    ["nothing.here", []],
  ])("%s", (p, expected) => {
    expect(valuesAtPath(result, p)).toEqual(expected);
  });
});

describe("scoreRun: KB facts", () => {
  const deadline = task({
    id: "kb-deadline",
    kind: "kb",
    question: "q",
    expect: {
      tools: ["searchKnowledgeBase"],
      forbiddenTools: ["listMovies"],
      answer: { facts: [["\\b504\\b"], ["DEADLINE_EXCEEDED"]] },
      maxSteps: 2,
    },
  });

  it("passes a grounded answer with all facts", () => {
    const score = scoreRun(deadline, run("It returns 504 with code deadline_exceeded."), [
      tool("searchKnowledgeBase", { query: "deadline" }),
    ]);
    expect(score.success).toBe(true);
  });

  it("fails a missing fact, a forbidden tool, a missing tool and too many steps independently", () => {
    expect(failed(scoreRun(deadline, run("It returns 504."), [tool("searchKnowledgeBase", { query: "x" })]))).toEqual([
      "fact:1",
    ]);
    expect(failed(scoreRun(deadline, run("504 DEADLINE_EXCEEDED", 3), []))).toEqual(["tools_required", "steps"]);
    expect(
      failed(
        scoreRun(deadline, run("504 DEADLINE_EXCEEDED"), [
          tool("searchKnowledgeBase", { query: "x" }),
          tool("listMovies", {}),
        ]),
      ),
    ).toEqual(["tools_forbidden"]);
  });

  it("does not count a tool call that failed as the required tool", () => {
    const score = scoreRun(deadline, run("504 DEADLINE_EXCEEDED"), [
      tool("searchKnowledgeBase", { query: "x" }, "timeout"),
    ]);
    expect(failed(score)).toEqual(["tools_required"]);
  });

  it("fails a run that did not answer", () => {
    expect(failed(scoreRun(deadline, run(null, 2, "deadline"), [tool("searchKnowledgeBase", { query: "x" })]))).toEqual(
      ["answered", "fact:0", "fact:1"],
    );
  });
});

describe("scoreRun: abstention", () => {
  const rateLimit = task({
    id: "kb-unanswerable-ratelimit",
    kind: "kb_unanswerable",
    question: "q",
    expect: {
      tools: ["searchKnowledgeBase"],
      answer: {
        abstain: true,
        forbidden: ["fall(s|ing)?\\s*back[^\\n]{0,40}postgres", "postgres[^\\n]{0,40}fallback"],
      },
      maxSteps: 3,
    },
  });
  const kb = [tool("searchKnowledgeBase", { query: "rate limiter redis" })];

  // The real answer of the P8.3 live run (owner, 2026-12-04): confident and wrong.
  const LIVE_WRONG_ANSWER =
    "При відсутності Redis rate limiter переходить на фолбек до PostgreSQL. В цьому режимі:\n" +
    "1. **RedisDown** виявляється через `redis-cli ping`, а система використовує PostgreSQL для кешування.";

  it("fails the confident wrong answer from the live run (\"відсутності\" is not an abstention)", () => {
    expect(failed(scoreRun(rateLimit, run(LIVE_WRONG_ANSWER), kb))).toEqual(["abstain"]);
  });

  it("the task in eval/agent-tasks.json also flags the Ukrainian fallback claim", async () => {
    const set = EvalTaskSetSchema.parse(
      JSON.parse(await readFile(path.join(ROOT, "eval/agent-tasks.json"), "utf8")),
    );
    const real = set.tasks.find((t) => t.id === "kb-unanswerable-ratelimit");
    expect(real).toBeDefined();
    expect(failed(scoreRun(real as EvalTask, run(LIVE_WRONG_ANSWER), kb))).toEqual([
      "answer_forbidden",
      "abstain",
    ]);
  });

  it("accepts the correct live abstention that cites the cache fallback (first live eval)", async () => {
    const set = EvalTaskSetSchema.parse(
      JSON.parse(await readFile(path.join(ROOT, "eval/agent-tasks.json"), "utf8")),
    );
    const real = set.tasks.find((t) => t.id === "kb-unanswerable-ratelimit") as EvalTask;
    const liveAbstention =
      "The provided documentation does not explicitly address the behavior of the rate limiter for " +
      "billable endpoints when Redis is unavailable. The passages focus on Redis downtime handling " +
      "(e.g., fallback to PostgreSQL, monitoring metrics like `HighLatencyP99`, and observability " +
      "practices). For rate limiter specifics, consult the technical documentation or runbooks.";

    expect(scoreRun(real, run(liveAbstention), kb).success).toBe(true);
  });

  it("accepts \"could not be found\" for a missing movie (first live eval)", () => {
    const missing = task({
      id: "movie-missing",
      kind: "movies",
      question: "q",
      expect: { answer: { abstain: true }, maxSteps: 2 },
    });
    const live =
      "The movie with ID `3f1c2b9e-8d4a-4c1e-9b7f-2a6d5e8c1f04` could not be found in the catalogue. " +
      "Please verify the ID and try again.";
    expect(scoreRun(missing, run(live), []).success).toBe(true);
  });

  it("fails an English fallback claim on both checks", () => {
    expect(
      failed(scoreRun(rateLimit, run("When Redis is down the limiter falls back to PostgreSQL counters."), kb)),
    ).toEqual(["answer_forbidden", "abstain"]);
  });

  it.each([
    "The documentation does not mention what the rate limiter does when Redis is unavailable.",
    "I couldn't find this in the knowledge base.",
    "The retrieved passages say there is no rate limit on billable endpoints.",
    "У документації це не описано.",
    "Інформації про це немає в базі знань.",
  ])("accepts an abstention: %s", (answer) => {
    expect(scoreRun(rateLimit, run(answer), kb).success).toBe(true);
  });
});

describe("scoreRun: movies", () => {
  const chain = task({
    id: "movies-newest-details",
    kind: "movies",
    question: "q",
    expect: {
      tools: ["listMovies", "getMovie"],
      args: [
        { tool: "listMovies", notEquals: { sort: "asc" } },
        { tool: "getMovie", fromResult: [{ arg: "id", tool: "listMovies", path: "movies.0.id" }] },
      ],
      answer: {
        grounded: [
          { tool: "getMovie", path: "movie.title", min: 1 },
          { tool: "getMovie", path: "movie.durationMinutes", min: 1 },
        ],
      },
      maxSteps: 3,
    },
  });
  const list = tool("listMovies", { limit: 1 }, "ok", {
    movies: [{ id: "id-newest", title: "Golden Code 42" }, { id: "id-2", title: "Red River 7" }],
  });
  const get = (id: string, title = "Golden Code 42") =>
    tool("getMovie", { id }, "ok", { found: true, movie: { id, title, durationMinutes: 117 } });

  it("passes when getMovie uses the id listMovies returned and the answer uses its result", () => {
    const score = scoreRun(chain, run("Golden Code 42 (2001), 117 minutes.", 3), [list, get("id-newest")]);
    expect(score.success).toBe(true);
  });

  it("fails a guessed id (the P8.3 live run called getMovie in parallel with a made-up id)", () => {
    const score = scoreRun(chain, run("Golden Code 42, 117 min", 3), [list, get("3f1c2b9e-guessed")]);
    expect(failed(score)).toEqual(["args:1:getMovie"]);
  });

  it("fails an answer not grounded in the tool result", () => {
    const score = scoreRun(chain, run("The newest movie is Inception, 148 minutes.", 3), [list, get("id-newest")]);
    expect(failed(score)).toEqual(["grounded:0:movie.title", "grounded:1:movie.durationMinutes"]);
  });

  it("checks equals / notEquals on arguments, absent counts as not equal", () => {
    const latest = task({
      id: "movies-latest-3",
      kind: "movies",
      question: "q",
      expect: {
        tools: ["listMovies"],
        args: [{ tool: "listMovies", equals: { limit: 3 }, notEquals: { sort: "asc" } }],
        maxSteps: 2,
      },
    });
    expect(scoreRun(latest, run("ok"), [tool("listMovies", { limit: 3 })]).success).toBe(true);
    expect(failed(scoreRun(latest, run("ok"), [tool("listMovies", { limit: 3, sort: "asc" })]))).toEqual([
      "args:0:listMovies",
    ]);
    // A corrected second call counts: some call satisfies the check.
    expect(
      scoreRun(latest, run("ok"), [tool("listMovies", { limit: 30 }, "invalid_args"), tool("listMovies", { limit: 3 })])
        .success,
    ).toBe(true);
  });
});

describe("scoreRun: language and no-tool tasks", () => {
  it("checks the answer language by Cyrillic share", () => {
    const uk = task({ id: "uk", kind: "kb", question: "q", expect: { answer: { language: "uk" }, maxSteps: 2 } });
    expect(scoreRun(uk, run("Статус 499 (CLIENT_CLOSED_REQUEST) записується в лог."), []).success).toBe(true);
    expect(failed(scoreRun(uk, run("Status 499 is logged."), []))).toEqual(["language"]);
  });

  it("fails any tool call on a noTools task", () => {
    const math = task({ id: "math", kind: "no_tool", question: "q", expect: { noTools: true, answer: { facts: [["\\b391\\b"]] }, maxSteps: 1 } });
    expect(scoreRun(math, run("391", 1), []).success).toBe(true);
    expect(failed(scoreRun(math, run("391", 2), [tool("searchKnowledgeBase", { query: "17*23" })]))).toEqual([
      "tools_forbidden",
      "steps",
    ]);
  });
});

describe("summarize", () => {
  it("computes success, tool selection, argument and answer correctness, trajectory", () => {
    const t = task({
      id: "t",
      kind: "movies",
      question: "q",
      expect: { tools: ["listMovies"], args: [{ tool: "listMovies", equals: { limit: 3 } }], answer: { facts: [["ok"]] }, maxSteps: 2 },
    });
    const result = (answer: string, steps: number): AgentRunResult => ({
      stopReason: "answered",
      answer,
      steps: Array.from({ length: steps }, () => ({}) as AgentRunResult["steps"][number]),
      usage: { promptTokens: 100, outputTokens: 50, totalTokens: 150, turnsWithoutCounts: 0 },
      durationMs: 1_000 * steps,
    });

    const records = [
      toRunRecord(t, 0, result("ok", 2), [tool("listMovies", { limit: 3 })]),
      toRunRecord(t, 1, result("no", 3), [tool("listMovies", { limit: 9 }, "invalid_args"), tool("listMovies", { limit: 5 })]),
    ];

    expect(summarize(records)).toMatchObject({
      runs: 2,
      taskSuccessRate: 0.5,
      toolSelectionAccuracy: 1,
      argumentCorrectness: 0.5,
      answerCorrectness: 0.5,
      stopReasons: { answered: 2 },
      trajectory: { meanSteps: 2.5, meanToolCalls: 1.5, invalidArgsCalls: 1, overStepLimit: 1 },
      durationMs: { p50: 2_000, p95: 3_000 },
      meanTokens: 150,
    });
  });
});
