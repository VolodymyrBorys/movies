import { describe, expect, it } from "vitest";
import { loadRagAnswerGeneratorConfig } from "./rag-answer-generator.ts";

describe("loadRagAnswerGeneratorConfig", () => {
  it("defaults to the stub", () => {
    expect(loadRagAnswerGeneratorConfig({})).toEqual({ kind: "stub" });
  });

  it("reads the fault mode with defaults and overrides", () => {
    expect(loadRagAnswerGeneratorConfig({ RAG_ANSWER_GENERATOR: "fault" })).toEqual({
      kind: "fault",
      latencyMs: 2_000,
      failureRate: 0,
    });
    expect(
      loadRagAnswerGeneratorConfig({
        RAG_ANSWER_GENERATOR: "fault",
        RAG_FAULT_LATENCY_MS: "3000",
        RAG_FAULT_FAILURE_RATE: "1",
      }),
    ).toEqual({ kind: "fault", latencyMs: 3_000, failureRate: 1 });
  });

  it("refuses the fault mode in production", () => {
    expect(() =>
      loadRagAnswerGeneratorConfig({ RAG_ANSWER_GENERATOR: "fault", NODE_ENV: "production" }),
    ).toThrow(/dev-only/);
  });

  it.each([
    ["unknown generator", { RAG_ANSWER_GENERATOR: "gemini" }],
    ["negative latency", { RAG_ANSWER_GENERATOR: "fault", RAG_FAULT_LATENCY_MS: "-1" }],
    ["rate above 1", { RAG_ANSWER_GENERATOR: "fault", RAG_FAULT_FAILURE_RATE: "1.5" }],
  ])("fails fast on %s", (_name, env) => {
    expect(() => loadRagAnswerGeneratorConfig(env)).toThrow(/^Invalid RAG answer generator configuration/);
  });
});
