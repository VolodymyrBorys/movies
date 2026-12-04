import { describe, expect, it } from "vitest";
import { loadAgentConfig } from "./agent.ts";

describe("loadAgentConfig", () => {
  it("has defaults from the P8.0 decision", () => {
    expect(loadAgentConfig({})).toEqual({
      ollamaUrl: "http://127.0.0.1:11434",
      chatModel: "qwen3:8b",
      think: "on",
      turnTimeoutMs: 30_000,
      numCtx: 8_192,
    });
  });

  it("reads overrides", () => {
    expect(
      loadAgentConfig({
        OLLAMA_URL: "http://ollama.local:11434",
        OLLAMA_CHAT_MODEL: "llama3.1:8b",
        AGENT_THINK: "omit",
        AGENT_TURN_TIMEOUT_MS: "45000",
        AGENT_NUM_CTX: "16384",
      }),
    ).toEqual({
      ollamaUrl: "http://ollama.local:11434",
      chatModel: "llama3.1:8b",
      think: "omit",
      turnTimeoutMs: 45_000,
      numCtx: 16_384,
    });
  });

  it.each([
    ["non-http url", { OLLAMA_URL: "ftp://ollama" }],
    ["blank model", { OLLAMA_CHAT_MODEL: "  " }],
    ["unknown think mode", { AGENT_THINK: "true" }],
    ["timeout below 1 s", { AGENT_TURN_TIMEOUT_MS: "500" }],
    ["non-integer timeout", { AGENT_TURN_TIMEOUT_MS: "1.5e3x" }],
    ["tiny context", { AGENT_NUM_CTX: "1024" }],
  ])("fails fast on %s", (_name, env) => {
    expect(() => loadAgentConfig(env)).toThrow(/^Invalid agent configuration/);
  });
});
