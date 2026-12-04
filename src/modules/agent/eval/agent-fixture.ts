import { z } from "zod";
import { AGENT_MODEL_ERROR_KINDS, TOOL_OUTCOMES } from "../agent-labels.ts";
import type { AgentLimits } from "../agent-loop.ts";
import { runAgent } from "../agent-loop.ts";
import { createAgentTools } from "../agent-tools.ts";
import type { ChatResult, ToolDefinition } from "../ollama-chat-client.ts";
import { ToolRegistry } from "../tool-registry.ts";
import {
  replayModel,
  replayRegistry,
  scoreRun,
  type EvalTask,
  type RecordedModelCall,
  type RecordedToolCall,
  type TaskScore,
} from "./agent-eval.ts";

// A recorded live run of one eval task (P8.5, `scripts/agent-eval.ts --record`), replayed
// offline by agent-eval-fixtures.test.ts: the recorded model turns and tool results go back
// through the real loop and scoring; the verdict must not change. Files are validated on
// load (they are hand-editable JSON).

export const AGENT_FIXTURE_VERSION = 1;

export interface AgentFixture {
  version: typeof AGENT_FIXTURE_VERSION;
  taskId: string;
  recordedAt: string;
  model: string;
  think: string;
  /** promptHash() at record time; a different current hash = stale fixture. */
  promptHash: string;
  limits: AgentLimits;
  modelCalls: RecordedModelCall[];
  toolCalls: RecordedToolCall[];
  verdict: TaskScore;
}

const ChatResultSchema = z.object({
  content: z.string(),
  toolCalls: z.array(
    z.union([
      z.object({ name: z.string(), ok: z.literal(true), arguments: z.unknown() }),
      z.object({ name: z.string(), ok: z.literal(false), error: z.string() }),
    ]),
  ),
  doneReason: z.string().nullable(),
  truncated: z.boolean(),
  contextSaturated: z.boolean(),
  thinkingLength: z.number(),
  usage: z.object({ promptTokens: z.number().nullable(), outputTokens: z.number().nullable() }),
  durations: z.object({
    wallMs: z.number(),
    totalMs: z.number().nullable(),
    loadMs: z.number().nullable(),
  }),
});

const ParsedToolCallSchema = z.union([
  z.object({ name: z.string(), ok: z.literal(true), arguments: z.unknown() }),
  z.object({ name: z.string(), ok: z.literal(false), error: z.string() }),
]);

export const AgentFixtureSchema = z.object({
  version: z.literal(AGENT_FIXTURE_VERSION),
  taskId: z.string(),
  recordedAt: z.string(),
  model: z.string(),
  think: z.string(),
  promptHash: z.string(),
  limits: z.object({
    maxSteps: z.number().int(),
    deadlineMs: z.number().int(),
    tokenBudget: z.number().int(),
    maxToolCallsPerStep: z.number().int(),
    maxModelRetries: z.number().int(),
    retryBaseDelayMs: z.number().int(),
  }),
  modelCalls: z.array(
    z.union([
      z.object({ ok: z.literal(true), turn: ChatResultSchema }),
      z.object({
        ok: z.literal(false),
        error: z.object({
          kind: z.enum(AGENT_MODEL_ERROR_KINDS),
          message: z.string(),
          retryable: z.boolean(),
        }),
      }),
    ]),
  ),
  toolCalls: z.array(
    z.object({
      call: ParsedToolCallSchema,
      execution: z.object({
        name: z.string(),
        outcome: z.enum(TOOL_OUTCOMES),
        content: z.string(),
        durationMs: z.number(),
      }),
    }),
  ),
  verdict: z.object({
    taskId: z.string(),
    success: z.boolean(),
    checks: z.array(z.object({ name: z.string(), pass: z.boolean(), detail: z.string().optional() })),
  }),
});

/** Parses a fixture file; the casts only bridge Zod's `unknown` arguments to our types. */
export function parseAgentFixture(json: unknown): AgentFixture {
  const parsed = AgentFixtureSchema.parse(json);
  return {
    ...parsed,
    modelCalls: parsed.modelCalls.map((call) =>
      call.ok ? { ok: true, turn: call.turn as ChatResult } : call,
    ),
    toolCalls: parsed.toolCalls as RecordedToolCall[],
    verdict: parsed.verdict as TaskScore,
  };
}

// --- Replay ------------------------------------------------------------------------------

/** Tool definitions the live eval declares (real tools; services are never called). */
export function agentToolDefinitions(): ToolDefinition[] {
  const unused = async (): Promise<never> => {
    throw new Error("replay must not call services");
  };
  return new ToolRegistry(
    createAgentTools({
      knowledgeBase: { search: unused },
      movies: { listMovieSummaries: unused, getMovieById: unused },
    }),
  ).definitions();
}

/**
 * Replays a fixture through the real loop and scores it with the current task definition.
 * Throws ReplayDivergedError when the loop asks for a call that wasn't recorded.
 */
export async function replayFixture(fixture: AgentFixture, task: EvalTask) {
  const registry = replayRegistry(agentToolDefinitions(), fixture.toolCalls);
  const result = await runAgent(
    { question: task.question },
    {
      model: replayModel(fixture.model, fixture.modelCalls),
      registry,
      // No waiting on replay: backoff 0, deadline generous.
      limits: { ...fixture.limits, retryBaseDelayMs: 0, deadlineMs: 60_000 },
    },
  );
  return { result, score: scoreRun(task, result, registry.replayed), replayed: registry.replayed };
}

/** "name:pass|fail" per check: the part of a verdict that must not change silently. */
export const verdictShape = (checks: ReadonlyArray<{ name: string; pass: boolean }>) =>
  checks.map((c) => `${c.name}:${c.pass ? "pass" : "fail"}`);
