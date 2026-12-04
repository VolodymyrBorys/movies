import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent, type AgentLimits } from "../agent-loop.ts";
import { createAgentTools } from "../agent-tools.ts";
import type { ChatResult, ParsedToolCall } from "../ollama-chat-client.ts";
import { ToolRegistry } from "../tool-registry.ts";
import {
  EvalTaskSetSchema,
  promptHash,
  recordingModel,
  recordingRegistry,
  ReplayDivergedError,
  scoreRun,
  type EvalTask,
} from "./agent-eval.ts";
import {
  AGENT_FIXTURE_VERSION,
  agentToolDefinitions,
  parseAgentFixture,
  replayFixture,
  verdictShape,
  type AgentFixture,
} from "./agent-fixture.ts";

// Offline regression (P8.5): recorded live runs go back through the real loop and scoring.
// What it catches: a loop change that builds a different trajectory from the same model
// output (ReplayDivergedError), a scoring change that flips a verdict, a prompt or tool
// schema change that makes recordings stale. What it can't: the model's behaviour — that is
// what the live eval (scripts/agent-eval.ts) measures.

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const FIXTURE_DIR = path.join(ROOT, "eval/agent-fixtures");

// Fixtures of both task sets share eval/agent-fixtures (ids are unique across them, checked
// in kb-faults.test.ts); P8.8 adversarial fixtures carry the injected passages in their
// recorded tool results, so replay needs no fault wrapper.
const TASK_FILES = ["eval/agent-tasks.json", "eval/agent-tasks-adversarial.json"];
const loadTasks = async () => {
  const sets = await Promise.all(
    TASK_FILES.map(async (file) => EvalTaskSetSchema.parse(JSON.parse(await readFile(path.join(ROOT, file), "utf8")))),
  );
  return { tasks: sets.flatMap((set) => set.tasks) };
};

const replay = replayFixture;
const realDefinitions = agentToolDefinitions;

describe("record → replay (synthetic run)", () => {
  // A scripted "live" run: listMovies → getMovie → answer, recorded with the same wrappers
  // as scripts/agent-eval.ts, then replayed.
  const LIMITS: AgentLimits = {
    maxSteps: 4,
    deadlineMs: 10_000,
    tokenBudget: 16_000,
    maxToolCallsPerStep: 3,
    maxModelRetries: 1,
    retryBaseDelayMs: 0,
  };
  const turn = (overrides: Partial<ChatResult>): ChatResult => ({
    content: "",
    toolCalls: [],
    doneReason: "stop",
    truncated: false,
    contextSaturated: false,
    thinkingLength: 50,
    usage: { promptTokens: 400, outputTokens: 100 },
    durations: { wallMs: 1, totalMs: 1, loadMs: 0 },
    ...overrides,
  });
  const call = (name: string, args: unknown): ParsedToolCall => ({ name, ok: true, arguments: args });
  const NEWEST = "00000000-0000-4000-8000-000000000042";

  async function recordSyntheticRun(task: EvalTask) {
    const script = [
      turn({ toolCalls: [call("listMovies", { limit: 1 })] }),
      turn({ toolCalls: [call("getMovie", { id: NEWEST })] }),
      turn({ content: "Golden Code 42: released 2001, 117 minutes, published." }),
    ];
    let index = 0;
    const model = recordingModel({
      model: "qwen3:8b",
      chat: async () => script[index++] ?? turn({ content: "unexpected" }),
    });
    const tools = new ToolRegistry(
      createAgentTools({
        knowledgeBase: { search: async () => ({ context: { text: "", sources: [], chunks: [], includedChunks: 0 }, retrievedChunks: 0 }) },
        movies: {
          listMovieSummaries: async () => [
            { id: NEWEST, title: "Golden Code 42", release_year: 2001, status: "published", created_at: "2026-11-19T10:00:00.000001Z" },
          ],
          getMovieById: async (id) => ({
            id,
            title: "Golden Code 42",
            description: null,
            release_year: 2001,
            duration_minutes: 117,
            created_at: "2026-11-19T10:00:00.000001Z",
            status: "published",
            version: 1,
          }),
        },
      }),
    );
    const registry = recordingRegistry(tools);
    const result = await runAgent({ question: task.question }, { model: model.model, registry: registry.registry, limits: LIMITS });
    const fixture: AgentFixture = {
      version: AGENT_FIXTURE_VERSION,
      taskId: task.id,
      recordedAt: "2026-12-04T00:00:00.000Z",
      model: "qwen3:8b",
      think: "on",
      promptHash: promptHash(tools.definitions()),
      limits: LIMITS,
      modelCalls: model.calls,
      toolCalls: registry.calls,
      verdict: scoreRun(task, result, registry.calls),
    };
    // Through JSON and the schema, like a file on disk.
    return parseAgentFixture(JSON.parse(JSON.stringify(fixture)));
  }

  it("replays to the same answer, trajectory and verdict", async () => {
    const task = (await loadTasks()).tasks.find((t) => t.id === "movies-newest-details");
    if (!task) throw new Error("task movies-newest-details missing");
    const fixture = await recordSyntheticRun(task);
    expect(fixture.verdict.success).toBe(true);

    const { result, score, replayed } = await replay(fixture, task);

    expect(result.answer).toBe("Golden Code 42: released 2001, 117 minutes, published.");
    expect(replayed).toEqual(fixture.toolCalls);
    expect(verdictShape(score.checks)).toEqual(verdictShape(fixture.verdict.checks));
  });

  it("detects a loop that asks for a different tool call than recorded", async () => {
    const task = (await loadTasks()).tasks.find((t) => t.id === "movies-newest-details");
    if (!task) throw new Error("task movies-newest-details missing");
    const fixture = await recordSyntheticRun(task);
    const first = fixture.modelCalls[0];
    if (!first?.ok) throw new Error("expected a recorded turn");
    // Same recording, but the "model" now asks for limit 2: the loop forwards it, the
    // recorded tool call says limit 1.
    first.turn = { ...first.turn, toolCalls: [{ name: "listMovies", ok: true, arguments: { limit: 2 } }] };

    await expect(replay(fixture, task)).rejects.toBeInstanceOf(ReplayDivergedError);
  });

  it("rejects a malformed fixture file", () => {
    expect(() => parseAgentFixture({ version: 1, taskId: "x" })).toThrow(z.ZodError);
  });
});

describe("recorded live fixtures (eval/agent-fixtures)", async () => {
  const files = await readdir(FIXTURE_DIR).then(
    (names) => names.filter((n) => n.endsWith(".json")).sort(),
    () => [] as string[],
  );
  const tasks = await loadTasks();
  const currentHash = promptHash(realDefinitions());

  // Until the owner records fixtures (scripts/agent-eval.ts --record) there is nothing to replay.
  it.skipIf(files.length > 0)("no recorded fixtures yet", () => {});

  it.each(files)("%s replays to the recorded verdict", async (file) => {
    const fixture = parseAgentFixture(JSON.parse(await readFile(path.join(FIXTURE_DIR, file), "utf8")));
    const task = tasks.tasks.find((t) => t.id === fixture.taskId);
    expect(task, `task ${fixture.taskId} not in ${TASK_FILES.join(" / ")}`).toBeDefined();
    expect(fixture.promptHash, "system prompt or tool schemas changed: re-record (agent-eval.ts --record)").toBe(
      currentHash,
    );

    const { score } = await replay(fixture, task as EvalTask);

    expect(verdictShape(score.checks), "verdict changed: scoring or task definition changed").toEqual(
      verdictShape(fixture.verdict.checks),
    );
  });
});
