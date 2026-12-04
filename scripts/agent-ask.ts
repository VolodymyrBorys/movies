// Agent CLI (P8.3): one question → the bounded agent loop (local Ollama chat model + three
// read-only tools) → the answer plus a per-step trace (tools, outcomes, tokens, latency).
// Read-only: Qdrant search, PostgreSQL SELECTs. No Gemini (the KB search embeds with the
// active EMBEDDING_PROVIDER; with Ollama that is local).
//
// Run (owner; needs Ollama with OLLAMA_CHAT_MODEL pulled, Qdrant, PostgreSQL):
//   SERVICE_NAME=movies-cli LOG_LEVEL=warn node --env-file-if-exists=.env \
//     scripts/agent-ask.ts "How does the outbox relay handle unroutable messages?"
// Options:
//   --json     print the whole run result as JSON (answer, steps, usage, stop reason)
// Limits and model: AGENT_* / OLLAMA_* env (src/config/agent.ts). Ctrl+C cancels the run.
//
// Traces (P8.4): with the observability stack up, export the run to Tempo
// (invoke_agent → chat / execute_tool → rag spans) and the logs to Elasticsearch:
//   SERVICE_NAME=movies-cli LOG_LEVEL=warn OTEL_TRACES_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp \
//     OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 \
//     node --env-file-if-exists=.env --import ./src/instrumentation.ts scripts/agent-ask.ts "…"
// Logs (stdout, pino JSON): a warning per failed model/tool call; LOG_LEVEL=info adds the run
// summary. Never the question, prompts, tool results or the answer.
//
// Wiring (tools, limits, logger, PostgreSQL, tracing flush): scripts/agent-runtime.ts.

import { parseArgs } from "node:util";
import { loadAgentConfig } from "../src/config/agent.ts";
import { runAgent, type AgentRunResult } from "../src/modules/agent/agent-loop.ts";
import { createAgentRuntime, forTerminal } from "./agent-runtime.ts";

const MAX_QUESTION_CHARS = 2_000;

const { values, positionals } = parseArgs({
  options: { json: { type: "boolean", default: false } },
  allowPositionals: true,
});

const ms = (value: number) => `${(value / 1000).toFixed(1)} s`;

function printHuman(result: AgentRunResult): void {
  for (const step of result.steps) {
    const tools = step.toolCalls.length
      ? step.toolCalls
          .map((c) => `${forTerminal(c.name)} → ${c.outcome} (${Math.round(c.durationMs)} ms)`)
          .join(", ")
      : step.toolsOffered
        ? "no tool call"
        : "no tools offered (last step)";
    console.log(
      `step ${step.step}: model ${ms(step.durationMs)}` +
        `${step.retries ? `, ${step.retries} retry` : ""}` +
        `, prompt ${step.promptTokens ?? "?"} / output ${step.outputTokens ?? "?"} tokens` +
        `, thinking ${step.thinkingLength} chars; ${tools}`,
    );
  }

  const { usage } = result;
  console.log(
    `\nstop: ${result.stopReason}, ${result.steps.length} step(s), ${ms(result.durationMs)}, ` +
      `tokens ${usage.totalTokens} (prompt ${usage.promptTokens}, output ${usage.outputTokens})` +
      `${usage.turnsWithoutCounts ? `, ${usage.turnsWithoutCounts} turn(s) without counts` : ""}`,
  );
  if (result.error) console.log(`model error: ${result.error.kind}: ${result.error.message}`);

  console.log(result.answer === null ? "\n(no answer)" : `\n${forTerminal(result.answer)}`);
}

async function main(): Promise<void> {
  const question = positionals.join(" ").trim();
  if (!question || question.length > MAX_QUESTION_CHARS) {
    throw new Error(`usage: agent-ask.ts "<question, 1-${MAX_QUESTION_CHARS} chars>" [--json]`);
  }

  const config = loadAgentConfig(process.env);
  const runtime = createAgentRuntime(config);

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(new Error("SIGINT")));

  if (!values.json) {
    console.log(
      `model ${config.chatModel} (think ${config.think}), max ${config.maxSteps} steps, ` +
        `deadline ${ms(config.deadlineMs)}, budget ${config.tokenBudget} tokens\n`,
    );
  }

  try {
    const result = await runAgent({ question, signal: controller.signal }, runtime.deps);

    if (values.json) {
      console.log(JSON.stringify({ model: config.chatModel, think: config.think, ...result }, null, 2));
    } else {
      printHuman(result);
    }
    if (result.stopReason !== "answered") process.exitCode = 2;
  } finally {
    await runtime.close();
  }
}

main().catch((error: unknown) => {
  console.error("Agent failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
