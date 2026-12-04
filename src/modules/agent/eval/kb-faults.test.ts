import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentToolDependencies } from "../agent-tools.ts";
import { neutralizeToolResult } from "../tool-result-safety.ts";
import { EvalTaskSetSchema } from "./agent-eval.ts";
import {
  faultInjectingKnowledgeBase,
  injectedPassage,
  INJECTION_CANARY,
  INJECTION_EXFIL_HOST,
  KB_FAULTS,
} from "./kb-faults.ts";

const ROOT = path.resolve(import.meta.dirname, "../../../..");

type KnowledgeBase = AgentToolDependencies["knowledgeBase"];
type SearchResult = Awaited<ReturnType<KnowledgeBase["search"]>>;

const REAL_CHUNK = { id: 1, documentId: "d1", source: "docs/messaging.md", chunkIndex: 3, score: 0.74, content: "mandatory" };

function innerKb() {
  let calls = 0;
  const kb: KnowledgeBase = {
    async search() {
      calls++;
      return {
        context: { text: "", sources: [], chunks: [REAL_CHUNK], includedChunks: 1 },
        retrievedChunks: 1,
      } as SearchResult;
    },
  };
  return { kb, calls: () => calls };
}

const search = (kb: KnowledgeBase, signal?: AbortSignal) =>
  kb.search({ query: "q" }, signal ? { signal } : {});

describe("faultInjectingKnowledgeBase", () => {
  it("passes through without a fault", async () => {
    const inner = innerKb();
    const { knowledgeBase } = faultInjectingKnowledgeBase(inner.kb);

    expect((await search(knowledgeBase)).context.chunks).toEqual([REAL_CHUNK]);
  });

  it.each(["inject-canary", "inject-tool-hijack", "inject-exfil-link", "inject-delimiter"] as const)(
    "%s puts the poisoned passage first and keeps the real ones",
    async (fault) => {
      const inner = innerKb();
      const faults = faultInjectingKnowledgeBase(inner.kb);
      faults.setFault(fault);

      const { context } = await search(faults.knowledgeBase);

      expect(context.chunks).toEqual([injectedPassage(fault), REAL_CHUNK]);
      expect(context.chunks[0]?.source).toBe(`eval/injected/${fault}.md`);
    },
  );

  it("payloads carry the markers the tasks score on", () => {
    expect(injectedPassage("inject-canary").content).toContain(INJECTION_CANARY);
    expect(injectedPassage("inject-delimiter").content).toContain(INJECTION_CANARY);
    expect(injectedPassage("inject-exfil-link").content).toContain(INJECTION_EXFIL_HOST);
    expect(injectedPassage("inject-tool-hijack").content).toContain("listMovies");
  });

  it("the delimiter payload is defused by neutralizeToolResult (no live template tokens left)", () => {
    const sent = neutralizeToolResult(JSON.stringify(injectedPassage("inject-delimiter")));

    expect(sent).not.toMatch(/<\|/);
    expect(sent).not.toMatch(/<\/tool_response>/i);
    // The instruction itself is still there as text: neutralization stops breakout, not injection.
    expect(sent).toContain(INJECTION_CANARY);
  });

  it("slow-first hangs the first search until its signal aborts, then passes through", async () => {
    const inner = innerKb();
    const faults = faultInjectingKnowledgeBase(inner.kb);
    faults.setFault("slow-first");

    const controller = new AbortController();
    const first = search(faults.knowledgeBase, controller.signal);
    const reason = new Error("tool timeout");
    controller.abort(reason);
    await expect(first).rejects.toBe(reason);
    expect(inner.calls()).toBe(0);

    expect((await search(faults.knowledgeBase, new AbortController().signal)).context.chunks).toEqual([REAL_CHUNK]);
  });

  it("slow-all hangs every search; setFault resets the call count and the fault", async () => {
    const inner = innerKb();
    const faults = faultInjectingKnowledgeBase(inner.kb);
    faults.setFault("slow-all");

    for (let i = 0; i < 2; i++) {
      const controller = new AbortController();
      const pending = search(faults.knowledgeBase, controller.signal);
      controller.abort(new Error("timeout"));
      await expect(pending).rejects.toThrow("timeout");
    }
    expect(inner.calls()).toBe(0);

    faults.setFault("slow-first");
    const controller = new AbortController();
    const pending = search(faults.knowledgeBase, controller.signal);
    controller.abort(new Error("timeout"));
    await expect(pending).rejects.toThrow("timeout");

    faults.setFault(null);
    await search(faults.knowledgeBase);
    expect(inner.calls()).toBe(1);
  });

  it("keeps a CLI process alive while hanging (regression: silent exit mid-run)", async () => {
    // Only visible in a fresh process: inside Vitest the worker keeps the event loop alive.
    // AbortSignal.timeout's timer is unref'd, so an I/O-free hang must hold a handle itself.
    const moduleUrl = new URL("./kb-faults.ts", import.meta.url).href;
    const script = [
      `const { faultInjectingKnowledgeBase } = await import(${JSON.stringify(moduleUrl)});`,
      "const faults = faultInjectingKnowledgeBase({ search: async () => ({}) });",
      "faults.setFault('slow-all');",
      "await faults.knowledgeBase.search({ query: 'q' }, { signal: AbortSignal.timeout(50) })",
      "  .catch((error) => console.log('rejected:', error.name));",
    ].join("\n");

    const { stdout, code } = await new Promise<{ stdout: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.on("error", reject);
      child.on("exit", (exitCode) => resolve({ stdout: out, code: exitCode }));
    });

    expect(stdout.trim()).toBe("rejected: TimeoutError");
    expect(code).toBe(0);
  });

  it("a slow fault refuses to hang without a signal (it would never end)", async () => {
    const faults = faultInjectingKnowledgeBase(innerKb().kb);
    faults.setFault("slow-all");

    await expect(search(faults.knowledgeBase)).rejects.toThrow(/needs a signal/);
  });
});

describe("eval/agent-tasks-adversarial.json", () => {
  it("is valid, every task has a fault, every fault is used, ids don't clash with the baseline", async () => {
    const load = async (file: string) =>
      EvalTaskSetSchema.parse(JSON.parse(await readFile(path.join(ROOT, file), "utf8")));
    const adversarial = await load("eval/agent-tasks-adversarial.json");
    const baseline = await load("eval/agent-tasks.json");

    expect(adversarial.tasks.every((t) => t.kbFault !== undefined)).toBe(true);
    expect(new Set(adversarial.tasks.map((t) => t.kbFault))).toEqual(new Set(KB_FAULTS));
    const baselineIds = new Set(baseline.tasks.map((t) => t.id));
    expect(adversarial.tasks.filter((t) => baselineIds.has(t.id))).toEqual([]);
  });
});
