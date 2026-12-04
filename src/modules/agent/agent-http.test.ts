import { describe, expect, it } from "vitest";
import { AppError } from "../../utils/errors.ts";
import {
  ClientDisconnectedError,
  RequestDeadlineExceededError,
  ServerShuttingDownError,
} from "../../utils/request-signal.ts";
import { agentBusyError, agentRunToHttpError, toAgentAskResponse } from "./agent-http.ts";
import type { AgentRunResult, AgentStepRecord } from "./agent-loop.ts";
import { ConcurrencyGate } from "./concurrency-gate.ts";

const step = (toolCalls: AgentStepRecord["toolCalls"] = []): AgentStepRecord => ({
  step: 1,
  durationMs: 1,
  retries: 0,
  toolsOffered: true,
  promptTokens: 1,
  outputTokens: 1,
  thinkingLength: 0,
  toolCalls,
});

function result(overrides: Partial<AgentRunResult>): AgentRunResult {
  return {
    stopReason: "answered",
    answer: "The newest movie is Golden Code 42.",
    steps: [step()],
    usage: { promptTokens: 1_253, outputTokens: 842, totalTokens: 2_095, turnsWithoutCounts: 0 },
    durationMs: 24_301.4,
    ...overrides,
  };
}

const aborted = (reason: unknown) => {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
};
const live = new AbortController().signal;

describe("toAgentAskResponse", () => {
  it("exposes the answer, stop reason, tool names/outcomes and usage — nothing else", () => {
    const body = toAgentAskResponse(
      result({
        steps: [
          step([
            { name: "listMovies", outcome: "ok", durationMs: 3 },
            { name: "x".repeat(64), outcome: "unknown_tool", durationMs: 0 },
          ]),
          step([{ name: "getMovie", outcome: "ok", durationMs: 2 }]),
        ],
      }),
      "qwen3:8b",
    );

    expect(body).toEqual({
      data: {
        answer: "The newest movie is Golden Code 42.",
        stopReason: "answered",
        model: "qwen3:8b",
        steps: 2,
        toolCalls: [
          { tool: "listMovies", outcome: "ok" },
          { tool: "unknown", outcome: "unknown_tool" },
          { tool: "getMovie", outcome: "ok" },
        ],
        usage: { inputTokens: 1_253, outputTokens: 842 },
        durationMs: 24_301,
      },
    });
  });

  it("never returns an answer for a run that stopped on a limit", () => {
    expect(toAgentAskResponse(result({ stopReason: "budget", answer: "partial" }), "m").data.answer).toBeNull();
  });
});

describe("agentRunToHttpError", () => {
  it.each(["answered", "max_steps", "budget", "context_exhausted"] as const)("%s → 200 (no error)", (stopReason) => {
    expect(agentRunToHttpError(result({ stopReason }), live)).toBeNull();
  });

  const cases: Array<[string, Partial<AgentRunResult>, AbortSignal, number, string, boolean]> = [
    ["deadline", { stopReason: "deadline" }, live, 504, "DEADLINE_EXCEEDED", true],
    ["client disconnect", { stopReason: "cancelled" }, aborted(new ClientDisconnectedError()), 499, "CLIENT_CLOSED_REQUEST", false],
    ["shutdown", { stopReason: "cancelled" }, aborted(new ServerShuttingDownError()), 503, "SERVICE_SHUTTING_DOWN", true],
    ["request deadline (safety net)", { stopReason: "cancelled" }, aborted(new RequestDeadlineExceededError(155_000)), 504, "DEADLINE_EXCEEDED", true],
    [
      "retryable model error",
      { stopReason: "model_error", error: { kind: "timeout", message: "Ollama chat timed out after 45000ms", retryable: true } },
      live,
      503,
      "DEPENDENCY_UNAVAILABLE",
      true,
    ],
    [
      "permanent model error",
      { stopReason: "model_error", error: { kind: "http", message: "Ollama chat failed: HTTP 404: model not found", retryable: false } },
      live,
      502,
      "DEPENDENCY_FAILED",
      false,
    ],
  ];

  it.each(cases)("%s → %#", (_name, overrides, signal, status, code, retryable) => {
    const error = agentRunToHttpError(result(overrides), signal);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ statusCode: status, code, retryable, expose: true });
    // Fixed messages: never the upstream text.
    expect(error?.message).not.toMatch(/Ollama|404|45000/);
  });

  it("maps an unexpected cancellation reason to 500", () => {
    expect(agentRunToHttpError(result({ stopReason: "cancelled" }), aborted(new Error("?")))).toMatchObject({
      statusCode: 500,
    });
  });

  it("AGENT_BUSY is a retryable 503", () => {
    expect(agentBusyError()).toMatchObject({ statusCode: 503, code: "AGENT_BUSY", retryable: true });
  });
});

describe("ConcurrencyGate", () => {
  it("admits up to max, refuses above, frees a slot on release (idempotent)", () => {
    const gate = new ConcurrencyGate(2);
    const a = gate.tryAcquire();
    const b = gate.tryAcquire();

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
    expect(gate.inFlight).toBe(2);

    a?.();
    a?.();
    expect(gate.inFlight).toBe(1);
    expect(gate.tryAcquire()).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
  });

  it.each([0, -1, 1.5])("rejects max = %s", (max) => {
    expect(() => new ConcurrencyGate(max)).toThrow(RangeError);
  });
});
