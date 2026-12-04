import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import { agentToolLabel } from "./agent-labels.ts";
import { withToolSpan } from "./agent-telemetry.ts";
import type { ToolRegistry } from "./tool-registry.ts";

// MCP server over the agent's tool registry (P8.7). A thin adapter: the registry stays the
// single source of the JSON Schemas (tools/list) and of argument validation, timeouts and
// result neutralization (tools/call). Low-level `Server` instead of `McpServer.registerTool`:
// the latter validates with its own Zod shapes, which would duplicate the schemas and
// replace our structured `invalid_args` results with SDK protocol errors.
//
// Error model (MCP spec): a tool problem (unknown tool, invalid arguments, timeout, failure)
// is a successful JSON-RPC response with `isError: true` and the registry's structured
// payload, so the client's model can see it and correct itself. Only a broken request (not
// tools/call-shaped) is a JSON-RPC error — the SDK handles those.
//
// LAB: simplified — no concurrency bound: an MCP client may call tools in parallel, and KB
// searches embed on the same local Ollama (P7.4 contention). Production would gate calls
// (ConcurrencyGate) or queue them. No auth: stdio only, the client is the local user.

export const MCP_SERVER_INFO = { name: "movies-tools", version: "0.1.0" } as const;

export interface McpServerDependencies {
  registry: ToolRegistry;
  log: Pick<Logger, "warn">;
}

export function createMcpServer(deps: McpServerDependencies): Server {
  const server = new Server(MCP_SERVER_INFO, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: deps.registry.definitions().map(
      (definition): Tool => ({
        name: definition.name,
        description: definition.description,
        // defineTool guarantees an object schema (it throws otherwise).
        inputSchema: definition.parameters as Tool["inputSchema"],
        annotations: { readOnlyHint: true, openWorldHint: false },
      }),
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const { name, arguments: args } = request.params;
    // The name is client input: as a metric/span label only through the closed set.
    const label = agentToolLabel(name);
    // Rethrows only on the client's cancellation (notifications/cancelled); the SDK then
    // sends no response, as the spec requires.
    const execution = await withToolSpan(label, extra.signal, () => "cancelled", () =>
      deps.registry.execute({ name, ok: true, arguments: args ?? {} }, extra.signal),
    );
    if (execution.outcome === "error" || execution.outcome === "timeout") {
      deps.log.warn(
        { tool: label, outcome: execution.outcome, err: execution.error },
        "MCP tool call failed",
      );
    }
    return {
      content: [{ type: "text", text: execution.content }],
      isError: execution.outcome !== "ok",
    };
  });

  return server;
}
