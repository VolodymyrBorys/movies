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
// LAB: simplified — movie tools read PostgreSQL through the repository, without the Redis
// list cache (the API path uses MovieService with the cache, P8.6). PostgreSQL is connected
// only when a movie tool is first called.

import { parseArgs } from "node:util";
import { loadAgentConfig } from "../src/config/agent.ts";
import { logger } from "../src/infrastructure/logger.ts";
import { shutdownTracing } from "../src/infrastructure/tracing.ts";
import { DEFAULT_LOOP_LIMITS, runAgent, type AgentRunResult } from "../src/modules/agent/agent-loop.ts";
import { createAgentTools, type AgentToolDependencies } from "../src/modules/agent/agent-tools.ts";
import { OllamaChatClient } from "../src/modules/agent/ollama-chat-client.ts";
import { ToolRegistry } from "../src/modules/agent/tool-registry.ts";
import { knowledgeBaseSearchService } from "../src/modules/rag/knowledge-base-search.service.ts";

const MAX_QUESTION_CHARS = 2_000;

const { values, positionals } = parseArgs({
  options: { json: { type: "boolean", default: false } },
  allowPositionals: true,
});

/** Lazily connected PostgreSQL + repository (importing them validates PG_* env). */
function lazyMovies() {
  let ready: Promise<{
    PG: typeof import("../src/infrastructure/postgres.ts").PG;
    repository: typeof import("../src/modules/movies/movies.repository.ts").moviesRepository;
  }> | null = null;

  const get = () => {
    ready ??= (async () => {
      const { PG } = await import("../src/infrastructure/postgres.ts");
      const { moviesRepository } = await import("../src/modules/movies/movies.repository.ts");
      await PG.start();
      return { PG, repository: moviesRepository };
    })();
    return ready;
  };

  const movies: AgentToolDependencies["movies"] = {
    async listMovieSummaries(limit, sort) {
      return (await get()).repository.listMovieSummaries(limit, sort);
    },
    async getMovieById(id) {
      return (await get()).repository.getMovieById(id);
    },
  };

  const close = async () => {
    if (!ready) return;
    try {
      await (await ready).PG.closeConnection();
    } catch {
      // start failed: nothing to close
    }
  };

  return { movies, close };
}

// Model output goes to a terminal: drop control characters (ANSI escapes could rewrite
// the screen), keep newlines and tabs.
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const forTerminal = (text: string) => text.replace(CONTROL_CHARS, "");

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
  const model = new OllamaChatClient({
    url: config.ollamaUrl,
    model: config.chatModel,
    think: config.think,
    timeoutMs: config.turnTimeoutMs,
    numCtx: config.numCtx,
  });
  const db = lazyMovies();
  const registry = new ToolRegistry(
    createAgentTools({ knowledgeBase: knowledgeBaseSearchService, movies: db.movies }),
  );

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(new Error("SIGINT")));

  if (!values.json) {
    console.log(
      `model ${config.chatModel} (think ${config.think}), max ${config.maxSteps} steps, ` +
        `deadline ${ms(config.deadlineMs)}, budget ${config.tokenBudget} tokens\n`,
    );
  }

  try {
    const result = await runAgent(
      { question, signal: controller.signal },
      {
        model,
        registry,
        log: logger.child({ component: "agent" }),
        limits: {
          ...DEFAULT_LOOP_LIMITS,
          maxSteps: config.maxSteps,
          deadlineMs: config.deadlineMs,
          tokenBudget: config.tokenBudget,
        },
      },
    );

    if (values.json) {
      console.log(JSON.stringify({ model: config.chatModel, think: config.think, ...result }, null, 2));
    } else {
      printHuman(result);
    }
    if (result.stopReason !== "answered") process.exitCode = 2;
  } finally {
    await db.close();
    // Flushes buffered spans/logs when the SDK is loaded (--import instrumentation.ts);
    // "disabled" otherwise. On "timeout" export timers keep the process alive: exit.
    const tracing = await shutdownTracing();
    if (tracing.outcome === "timeout") process.exit(process.exitCode ?? 1);
  }
}

main().catch((error: unknown) => {
  console.error("Agent failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
