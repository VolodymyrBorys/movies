import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The real `scripts/mcp-server.ts` as a child process over stdio (P8.7): stdout must carry
// JSON-RPC only — one stray log line breaks the client — and closing stdin must end the
// process. No network: only initialize, tools/list and a call rejected by validation (no
// PostgreSQL / Qdrant / Ollama). The env is minimal on purpose (no OTEL_*, no .env).

const SCRIPT = fileURLToPath(new URL("../../../scripts/mcp-server.ts", import.meta.url));

interface RunResult {
  stdoutLines: string[];
  stderr: string;
  exitCode: number | null;
}

function runSession(requests: object[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: {
        PATH: process.env["PATH"] ?? "",
        NODE_ENV: "test",
        SERVICE_NAME: "movies-mcp",
        LOG_DESTINATION: "stderr",
        LOG_LEVEL: "info",
        // Required by the config; never connected (no movie tool reaches PostgreSQL here).
        PG_DATABASE: "movies_test",
        PG_PRIMARY_HOST: "127.0.0.1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const expected = requests.filter((r) => "id" in r).length;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`MCP server did not finish; stderr: ${stderr}`));
    }, 15_000);

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      // All responses in: close stdin, as a client ends a session.
      if (stdout.split("\n").filter(Boolean).length >= expected) child.stdin.end();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("exit", (exitCode) => {
      clearTimeout(timer);
      resolve({ stdoutLines: stdout.split("\n").filter(Boolean), stderr, exitCode });
    });

    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

describe("MCP server over stdio (child process)", () => {
  it("stdout is JSON-RPC only, logs go to stderr, stdin EOF exits 0", async () => {
    const { stdoutLines, stderr, exitCode } = await runSession([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "stdio-test", version: "0.0.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "getMovie", arguments: { id: "x" } } },
    ]);

    const messages = stdoutLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages.every((m) => m["jsonrpc"] === "2.0")).toBe(true);
    expect(messages.map((m) => m["id"])).toEqual([1, 2, 3]);

    const [init, list, call] = messages as Array<{ result: Record<string, unknown> }>;
    expect(init?.result["serverInfo"]).toEqual({ name: "movies-tools", version: "0.1.0" });
    expect((list?.result["tools"] as Array<{ name: string }>).map((t) => t.name)).toEqual([
      "searchKnowledgeBase",
      "listMovies",
      "getMovie",
    ]);
    expect(call?.result["isError"]).toBe(true);

    // pino JSON on stderr, with the service name; the shutdown reason is stdin EOF.
    const logs = stderr
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logs.map((l) => l["msg"])).toEqual(
      expect.arrayContaining(["MCP server ready on stdio", "MCP server stopping"]),
    );
    expect(logs.every((l) => l["service"] === "movies-mcp")).toBe(true);
    expect(logs.find((l) => l["msg"] === "MCP server stopping")?.["reason"]).toBe("stdin closed");
    expect(exitCode).toBe(0);
  });
});
