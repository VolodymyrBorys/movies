// Shared wiring of the agent CLIs (agent-ask.ts, agent-eval.ts): Ollama chat client, the three
// read-only tools, loop limits and logger from AgentConfig. Not a script by itself.
//
// LAB: simplified — movie tools read PostgreSQL through the repository, without the Redis
// list cache (the API path uses MovieService with the cache, P8.6). PostgreSQL is connected
// only when a movie tool is first called (importing it validates the PG_* env).

import type { AgentConfig, AgentThinkMode } from "../src/config/agent.ts";
import { logger } from "../src/infrastructure/logger.ts";
import { shutdownTracing } from "../src/infrastructure/tracing.ts";
import { DEFAULT_LOOP_LIMITS, type AgentDependencies } from "../src/modules/agent/agent-loop.ts";
import { createAgentTools, type AgentToolDependencies } from "../src/modules/agent/agent-tools.ts";
import { OllamaChatClient } from "../src/modules/agent/ollama-chat-client.ts";
import { ToolRegistry } from "../src/modules/agent/tool-registry.ts";
import { knowledgeBaseSearchService } from "../src/modules/rag/knowledge-base-search.service.ts";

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

export interface AgentRuntime {
  deps: Required<Pick<AgentDependencies, "model" | "registry" | "limits" | "log">>;
  think: AgentThinkMode;
  /** Closes PostgreSQL and flushes spans/logs; exits on a tracing timeout (export timers). */
  close(): Promise<void>;
}

export function createAgentRuntime(
  config: AgentConfig,
  overrides: { think?: AgentThinkMode } = {},
): AgentRuntime {
  const think = overrides.think ?? config.think;
  const db = lazyMovies();
  return {
    think,
    deps: {
      model: new OllamaChatClient({
        url: config.ollamaUrl,
        model: config.chatModel,
        think,
        timeoutMs: config.turnTimeoutMs,
        numCtx: config.numCtx,
      }),
      registry: new ToolRegistry(
        createAgentTools({ knowledgeBase: knowledgeBaseSearchService, movies: db.movies }),
      ),
      limits: {
        ...DEFAULT_LOOP_LIMITS,
        maxSteps: config.maxSteps,
        deadlineMs: config.deadlineMs,
        tokenBudget: config.tokenBudget,
      },
      log: logger.child({ component: "agent" }),
    },
    async close() {
      await db.close();
      // Flushes buffered spans/logs when the SDK is loaded (--import instrumentation.ts);
      // "disabled" otherwise. On "timeout" export timers keep the process alive: exit.
      const tracing = await shutdownTracing();
      if (tracing.outcome === "timeout") process.exit(process.exitCode ?? 1);
    },
  };
}

// Model output goes to a terminal: drop control characters (ANSI escapes could rewrite
// the screen), keep newlines and tabs.
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
export const forTerminal = (text: string) => text.replace(CONTROL_CHARS, "");
