// MCP server, stdio (P8.7): the agent's three read-only tools (searchKnowledgeBase,
// listMovies, getMovie) for external MCP clients (Claude Code, MCP Inspector). Tools only —
// no agent loop, no chat model: the client's model decides which tool to call.
//
// Run: `npm run mcp` (sets SERVICE_NAME=movies-mcp LOG_DESTINATION=stderr). stdout is the
// JSON-RPC channel: nothing else may write to it — logs go to stderr (LOG_DESTINATION).
// Register in Claude Code (owner):
//   claude mcp add movies -- npm --prefix /path/to/movies run --silent mcp
// Inspect: npx @modelcontextprotocol/inspector npm run --silent mcp
// (`--silent`: npm itself prints the script banner to stdout otherwise.)
//
// Needs Qdrant + the embedding provider for searchKnowledgeBase, PostgreSQL for the movie
// tools (connected on first call). Read-only. Traces with `--import ./src/instrumentation.ts`
// and OTEL_* as in agent-ask.ts; one `execute_tool <tool>` root span per call.
// LAB: simplified — agent_tool_calls_total is counted but not scraped (no /metrics here).

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { logger } from "../src/infrastructure/logger.ts";
import { shutdownTracing } from "../src/infrastructure/tracing.ts";
import { createAgentTools } from "../src/modules/agent/agent-tools.ts";
import { createMcpServer } from "../src/modules/agent/mcp-server.ts";
import { ToolRegistry } from "../src/modules/agent/tool-registry.ts";
import { knowledgeBaseSearchService } from "../src/modules/rag/knowledge-base-search.service.ts";
import { lazyMovies } from "./agent-runtime.ts";

const log = logger.child({ component: "mcp" });
const db = lazyMovies();
const registry = new ToolRegistry(
  createAgentTools({ knowledgeBase: knowledgeBaseSearchService, movies: db.movies }),
);
const server = createMcpServer({ registry, log });

let closing = false;
async function shutdown(reason: string, exitCode: number): Promise<void> {
  if (closing) return;
  closing = true;
  log.info({ reason }, "MCP server stopping");
  try {
    await server.close();
    await db.close();
    await shutdownTracing();
  } catch (error: unknown) {
    log.error({ err: error }, "MCP server shutdown failed");
    exitCode = 1;
  }
  // Explicit exit: clients stop a stdio server by closing stdin or a signal, and leftover
  // handles (Redis reconnects, export timers) must not keep it alive.
  process.exit(exitCode);
}

// The client closed stdin (normal end of a session). StdioServerTransport (SDK 1.32) listens
// only for `data`/`error` on stdin, so EOF must be handled here; onclose covers server.close().
process.stdin.once("end", () => void shutdown("stdin closed", 0));
server.onclose = () => void shutdown("transport closed", 0);
server.onerror = (error) => log.warn({ err: error }, "MCP protocol error");
process.once("SIGINT", () => void shutdown("SIGINT", 0));
process.once("SIGTERM", () => void shutdown("SIGTERM", 0));

try {
  await server.connect(new StdioServerTransport());
  log.info({ tools: registry.names }, "MCP server ready on stdio");
} catch (error: unknown) {
  log.error({ err: error }, "MCP server failed to start");
  await shutdown("start failed", 1);
}
