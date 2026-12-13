import { describe, expect, it } from "vitest";
import { loadReviewGeneratorConfig } from "./review-generator.ts";

describe("loadReviewGeneratorConfig", () => {
  it("defaults to local Ollama with the agent's model and URL defaults", () => {
    expect(loadReviewGeneratorConfig({})).toEqual({
      kind: "ollama",
      url: "http://127.0.0.1:11434",
      model: "qwen3:8b",
      timeoutMs: 60_000,
    });
  });

  it("reads OLLAMA_URL, OLLAMA_CHAT_MODEL and REVIEW_OLLAMA_TIMEOUT_MS", () => {
    expect(
      loadReviewGeneratorConfig({
        OLLAMA_URL: "http://host.docker.internal:11434",
        OLLAMA_CHAT_MODEL: "llama3.1:8b",
        REVIEW_OLLAMA_TIMEOUT_MS: "30000",
      }),
    ).toEqual({
      kind: "ollama",
      url: "http://host.docker.internal:11434",
      model: "llama3.1:8b",
      timeoutMs: 30_000,
    });
  });

  it("gemini ignores the other settings (Gemini stub; real calls only in code)", () => {
    expect(
      loadReviewGeneratorConfig({ REVIEW_GENERATOR: "gemini", REVIEW_FAKE_FAILURE_RATE: "1" }),
    ).toEqual({ kind: "gemini" });
  });

  it("reads the fake settings with defaults", () => {
    expect(loadReviewGeneratorConfig({ REVIEW_GENERATOR: "fake" })).toEqual({
      kind: "fake",
      latencyMs: 2_000,
      failureRate: 0,
    });
    expect(
      loadReviewGeneratorConfig({
        REVIEW_GENERATOR: "fake",
        REVIEW_FAKE_LATENCY_MS: "50",
        REVIEW_FAKE_FAILURE_RATE: "0.25",
      }),
    ).toEqual({ kind: "fake", latencyMs: 50, failureRate: 0.25 });
  });

  it.each([
    ["unknown generator (old name)", { REVIEW_GENERATOR: "stub" }, /REVIEW_GENERATOR/],
    ["Ollama timeout above the 90 s handler deadline budget", { REVIEW_OLLAMA_TIMEOUT_MS: "90000" }, /REVIEW_OLLAMA_TIMEOUT_MS/],
    ["OLLAMA_URL not http(s)", { OLLAMA_URL: "ftp://x" }, /OLLAMA_URL/],
    ["failure rate > 1", { REVIEW_GENERATOR: "fake", REVIEW_FAKE_FAILURE_RATE: "1.5" }, /REVIEW_FAKE_FAILURE_RATE/],
    ["negative latency", { REVIEW_GENERATOR: "fake", REVIEW_FAKE_LATENCY_MS: "-1" }, /REVIEW_FAKE_LATENCY_MS/],
    ["latency not a number", { REVIEW_GENERATOR: "fake", REVIEW_FAKE_LATENCY_MS: "abc" }, /REVIEW_FAKE_LATENCY_MS/],
  ])("fails fast on %s", (_case, env, message) => {
    expect(() => loadReviewGeneratorConfig(env)).toThrow(message);
  });

  it("refuses the fake generator in production", () => {
    expect(() =>
      loadReviewGeneratorConfig({ REVIEW_GENERATOR: "fake", NODE_ENV: "production" }),
    ).toThrow(/dev-only/);
  });
});
