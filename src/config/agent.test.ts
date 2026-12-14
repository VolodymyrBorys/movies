import { describe, expect, it } from "vitest";
import { loadAgentConfig } from "./agent.ts";

describe("loadAgentConfig", () => {
  it("has defaults from the P8.0 / P8.3 decisions", () => {
    expect(loadAgentConfig({})).toEqual({
      ollamaUrl: "http://127.0.0.1:11434",
      chatModel: "qwen3:8b",
      think: "off",
      turnTimeoutMs: 45_000,
      numCtx: 8_192,
      deadlineMs: 150_000,
      maxSteps: 4,
      tokenBudget: 16_000,
      maxConcurrent: 1,
    });
  });

  it("reads overrides", () => {
    expect(
      loadAgentConfig({
        OLLAMA_URL: "http://ollama.local:11434",
        OLLAMA_CHAT_MODEL: "llama3.1:8b",
        AGENT_THINK: "omit",
        AGENT_TURN_TIMEOUT_MS: "60000",
        AGENT_NUM_CTX: "16384",
        AGENT_DEADLINE_MS: "120000",
        AGENT_MAX_STEPS: "6",
        AGENT_TOKEN_BUDGET: "30000",
        AGENT_MAX_CONCURRENT: "2",
      }),
    ).toEqual({
      ollamaUrl: "http://ollama.local:11434",
      chatModel: "llama3.1:8b",
      think: "omit",
      turnTimeoutMs: 60_000,
      numCtx: 16_384,
      deadlineMs: 120_000,
      maxSteps: 6,
      tokenBudget: 30_000,
      maxConcurrent: 2,
    });
  });

  it.each([
    ["non-http url", { OLLAMA_URL: "ftp://ollama" }],
    ["blank model", { OLLAMA_CHAT_MODEL: "  " }],
    ["unknown think mode", { AGENT_THINK: "true" }],
    ["timeout below 1 s", { AGENT_TURN_TIMEOUT_MS: "500" }],
    ["non-integer timeout", { AGENT_TURN_TIMEOUT_MS: "1.5e3x" }],
    ["tiny context", { AGENT_NUM_CTX: "1024" }],
    ["zero steps", { AGENT_MAX_STEPS: "0" }],
    ["too many steps", { AGENT_MAX_STEPS: "11" }],
    ["tiny token budget", { AGENT_TOKEN_BUDGET: "100" }],
    ["deadline above 10 min", { AGENT_DEADLINE_MS: "700000" }],
    ["zero concurrency", { AGENT_MAX_CONCURRENT: "0" }],
  ])("fails fast on %s", (_name, env) => {
    expect(() => loadAgentConfig(env)).toThrow(/^Invalid agent configuration/);
  });
});
