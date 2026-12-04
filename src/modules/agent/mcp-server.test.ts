import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { installTestTracing } from "../../test/otel-test-context.ts";
import { createAgentTools, type AgentToolDependencies } from "./agent-tools.ts";
import { createMcpServer } from "./mcp-server.ts";
import { defineTool, TOOL_FAILURE_NOTE, ToolRegistry } from "./tool-registry.ts";

// Client ↔ server over the SDK's in-memory transport: the real JSON-RPC framing, request
// handlers and cancellation, no process and no network. The tools are the real agent tools
// over fake services. Fakes are plain functions (no vi.fn): see tool-registry.test.ts.

const tracing = installTestTracing();
afterAll(() => tracing.teardown());
beforeEach(() => tracing.reset());

const MOVIE_ID = "0b8f8f5e-2f4c-4a54-9a4e-6d3f1c2b9a10";

interface Harness {
  client: Client;
  warnings: Array<Record<string, unknown>>;
  kbSignals: AbortSignal[];
}

let harness: Harness | null = null;
afterEach(async () => {
  await harness?.client.close();
  harness = null;
});

function services(overrides: Partial<AgentToolDependencies> = {}, kbSignals: AbortSignal[] = []) {
  const deps: AgentToolDependencies = {
    knowledgeBase: {
      async search(_input, options) {
        if (options?.signal) kbSignals.push(options.signal);
        return {
          context: {
            text: "",
            chunks: [
              { source: "docs/outbox.md", documentId: "d1", chunkIndex: 0, score: 0.81234, content: "Relay" },
            ],
          },
          retrievedChunks: 1,
        } as unknown as Awaited<ReturnType<AgentToolDependencies["knowledgeBase"]["search"]>>;
      },
    },
    movies: {
      async listMovieSummaries() {
        return [];
      },
      async getMovieById() {
        return null;
      },
    },
    ...overrides,
  };
  return deps;
}

async function connect(registry: ToolRegistry, kbSignals: AbortSignal[] = []): Promise<Harness> {
  const warnings: Array<Record<string, unknown>> = [];
  const server = createMcpServer({
    registry,
    log: { warn: ((obj: Record<string, unknown>) => void warnings.push(obj)) as never },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  harness = { client, warnings, kbSignals };
  return harness;
}

const payload = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  const [first] = result.content as Array<{ type: string; text: string }>;
  expect(first?.type).toBe("text");
  return JSON.parse(first?.text ?? "") as Record<string, unknown>;
};

describe("MCP server", () => {
  it("lists the registry's tools with their JSON Schemas, read-only", async () => {
    const registry = new ToolRegistry(createAgentTools(services()));
    const { client } = await connect(registry);

    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name)).toEqual(["searchKnowledgeBase", "listMovies", "getMovie"]);
    for (const [i, definition] of registry.definitions().entries()) {
      expect(tools[i]?.inputSchema).toEqual(definition.parameters);
      expect(tools[i]?.description).toBe(definition.description);
      expect(tools[i]?.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    }
  });

  it("runs a tool: isError false, the registry's result, one execute_tool span", async () => {
    const { client, warnings } = await connect(new ToolRegistry(createAgentTools(services())));

    const result = await client.callTool({ name: "searchKnowledgeBase", arguments: { query: "outbox" } });

    expect(result.isError).toBe(false);
    expect(payload(result)).toEqual({
      ok: true,
      result: {
        passages: [{ source: "docs/outbox.md", documentId: "d1", chunkIndex: 0, score: 0.812, content: "Relay" }],
        retrievedChunks: 1,
      },
    });
    expect(warnings).toEqual([]);
    const spans = tracing.spans().filter((s) => s.name === "execute_tool searchKnowledgeBase");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes["agent.tool.outcome"]).toBe("ok");
  });

  it("invalid arguments → isError with the structured invalid_args result (not a protocol error)", async () => {
    const { client } = await connect(new ToolRegistry(createAgentTools(services())));

    const result = await client.callTool({ name: "getMovie", arguments: { id: "not-a-uuid" } });

    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ ok: false, error: { code: "invalid_args", retryable: false } });
  });

  it("missing arguments are validated as {} (required fields reported)", async () => {
    const { client } = await connect(new ToolRegistry(createAgentTools(services())));

    const result = await client.callTool({ name: "searchKnowledgeBase" });

    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ error: { code: "invalid_args" } });
  });

  it("unknown tool → isError unknown_tool, span labelled unknown, name not echoed", async () => {
    const { client } = await connect(new ToolRegistry(createAgentTools(services())));

    const result = await client.callTool({ name: "dropTable<script>", arguments: {} });

    expect(result.isError).toBe(true);
    const body = payload(result);
    expect(body).toMatchObject({ error: { code: "unknown_tool" } });
    expect(JSON.stringify(body)).not.toContain("dropTable");
    expect(tracing.spans().map((s) => s.name)).toEqual(["execute_tool unknown"]);
  });

  it("tool failure → isError internal_error, logged as a warning with the cause", async () => {
    const failure = new Error("connection refused 10.0.0.5:5432");
    const deps = services({
      movies: {
        async listMovieSummaries() {
          throw failure;
        },
        async getMovieById() {
          return null;
        },
      },
    });
    const { client, warnings } = await connect(new ToolRegistry(createAgentTools(deps)));

    const result = await client.callTool({ name: "listMovies", arguments: {} });

    expect(result.isError).toBe(true);
    const body = payload(result);
    expect(body).toEqual({
      ok: false,
      error: { code: "internal_error", message: "Tool failed", retryable: false },
      note: TOOL_FAILURE_NOTE,
    });
    expect(JSON.stringify(body)).not.toContain("10.0.0.5");
    expect(warnings).toEqual([{ tool: "listMovies", outcome: "error", err: failure }]);
  });

  it("tool timeout → isError timeout, retryable", async () => {
    const slow = defineTool({
      name: "slow",
      description: "never finishes",
      schema: z.object({}),
      timeoutMs: 20, idempotent: false,
      execute: () => new Promise(() => {}),
    });
    const { client, warnings } = await connect(new ToolRegistry([slow]));

    const result = await client.callTool({ name: "slow", arguments: {} });

    expect(result.isError).toBe(true);
    expect(payload(result)).toMatchObject({ error: { code: "timeout", retryable: true } });
    expect(warnings).toMatchObject([{ outcome: "timeout" }]);
  });

  it("client cancellation aborts the tool's signal; no response, no warning", async () => {
    const kbSignals: AbortSignal[] = [];
    let started!: () => void;
    const searchStarted = new Promise<void>((resolve) => (started = resolve));
    const deps = services({
      knowledgeBase: {
        search(_input, options) {
          if (options?.signal) kbSignals.push(options.signal);
          started();
          return new Promise((_resolve, reject) =>
            options?.signal?.addEventListener("abort", () => reject(options.signal?.reason as Error)),
          );
        },
      },
    });
    const { client, warnings } = await connect(new ToolRegistry(createAgentTools(deps)), kbSignals);

    const controller = new AbortController();
    const call = client.callTool({ name: "searchKnowledgeBase", arguments: { query: "q" } }, undefined, {
      signal: controller.signal,
    });
    await searchStarted;
    controller.abort(new Error("user cancelled"));

    await expect(call).rejects.toThrow(/user cancelled/);
    // notifications/cancelled reaches the server asynchronously.
    await expect.poll(() => kbSignals[0]?.aborted).toBe(true);
    expect(warnings).toEqual([]);
    // The client stays usable after a cancelled call.
    const next = await client.callTool({ name: "getMovie", arguments: { id: MOVIE_ID } });
    expect(payload(next)).toEqual({ ok: true, result: { found: false } });
  });
});
