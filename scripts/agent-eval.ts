// Live agent eval (P8.5): runs the task set (eval/agent-tasks.json) through the real agent
// (local Ollama chat model + read-only tools on Qdrant/PostgreSQL), scores every run
// deterministically (src/modules/agent/eval/agent-eval.ts) and writes a report.
//
// Run (owner; needs Ollama, Qdrant with the eval corpus indexed, PostgreSQL; ~20 s per model
// call, 13 tasks ≈ 8–10 min per pass on a laptop):
//   SERVICE_NAME=movies-cli LOG_LEVEL=warn node --env-file-if-exists=.env scripts/agent-eval.ts
// Options:
//   --runs <n>             passes over the task set (default 1)
//   --think on|off|omit    override AGENT_THINK (compare models' thinking on the same set)
//   --tasks <id,id>        only these tasks
//   --tasks-file <path>    task set (default eval/agent-tasks.json); P8.8 exercises:
//                          eval/agent-tasks-adversarial.json (prompt injection, tool timeout
//                          via KB faults injected at retrieval time — nothing written to Qdrant)
//   --record               write eval/agent-fixtures/<task>.json from the first run of each
//                          task: the offline regression test replays them (`npm test`)
//   --label <text>         report name suffix
//   --rescore              no live calls: replay every fixture through the current loop and
//                          scoring, print verdict changes and write the new verdicts (after a
//                          deliberate scoring or task change; review the diff before commit)
// Report: docs/eval/runs/<ts>-agent-eval-<model>[-think-<mode>][-<label>].json (answers
// included: they are model output on eval questions, not user data).

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { AGENT_THINK_MODES, loadAgentConfig, type AgentThinkMode } from "../src/config/agent.ts";
import { runAgent } from "../src/modules/agent/agent-loop.ts";
import {
  EvalTaskSetSchema,
  type EvalTaskSet,
  perTask,
  promptHash,
  recordingModel,
  recordingRegistry,
  summarize,
  toRunRecord,
  type RunRecord,
} from "../src/modules/agent/eval/agent-eval.ts";
import {
  AGENT_FIXTURE_VERSION,
  parseAgentFixture,
  replayFixture,
  verdictShape,
  type AgentFixture,
} from "../src/modules/agent/eval/agent-fixture.ts";
import { faultInjectingKnowledgeBase, type FaultInjectingKnowledgeBase } from "../src/modules/agent/eval/kb-faults.ts";
import { createAgentRuntime, forTerminal } from "./agent-runtime.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE_DIR = path.join(ROOT, "eval/agent-fixtures");
const REPORT_DIR = path.join(ROOT, "docs/eval/runs");

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "1" },
    think: { type: "string" },
    tasks: { type: "string" },
    "tasks-file": { type: "string", default: "eval/agent-tasks.json" },
    record: { type: "boolean", default: false },
    label: { type: "string" },
    rescore: { type: "boolean", default: false },
  },
});
const TASKS_FILE = path.resolve(ROOT, values["tasks-file"]);

async function rescore(taskSet: EvalTaskSet): Promise<void> {
  const files = (await readdir(FIXTURE_DIR)).filter((name) => name.endsWith(".json")).sort();
  let changed = 0;
  for (const file of files) {
    const fixturePath = path.join(FIXTURE_DIR, file);
    const fixture = parseAgentFixture(JSON.parse(await readFile(fixturePath, "utf8")));
    const task = taskSet.tasks.find((t) => t.id === fixture.taskId);
    if (!task) {
      console.log(`${file}: task ${fixture.taskId} not in ${path.relative(ROOT, TASKS_FILE)}, skipped`);
      continue;
    }
    const { score } = await replayFixture(fixture, task);
    const before = verdictShape(fixture.verdict.checks);
    const after = verdictShape(score.checks);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    changed++;
    console.log(
      `${file}: ${fixture.verdict.success ? "ok" : "FAIL"} → ${score.success ? "ok" : "FAIL"}; ` +
        `removed [${before.filter((c) => !after.includes(c)).join(", ")}] added [${after.filter((c) => !before.includes(c)).join(", ")}]`,
    );
    await writeFile(fixturePath, `${JSON.stringify({ ...fixture, verdict: score }, null, 2)}\n`);
  }
  console.log(`${files.length} fixture(s), ${changed} verdict(s) changed`);
}

async function main(): Promise<void> {
  const taskSet = EvalTaskSetSchema.parse(JSON.parse(await readFile(TASKS_FILE, "utf8")));
  if (values.rescore) return rescore(taskSet);

  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 20) throw new Error("--runs must be 1-20");
  const think = values.think as AgentThinkMode | undefined;
  if (think !== undefined && !AGENT_THINK_MODES.includes(think)) {
    throw new Error(`--think must be one of ${AGENT_THINK_MODES.join("|")}`);
  }

  const only = values.tasks?.split(",").map((id) => id.trim()).filter(Boolean);
  const unknown = only?.filter((id) => !taskSet.tasks.some((t) => t.id === id)) ?? [];
  if (unknown.length) throw new Error(`unknown task(s): ${unknown.join(", ")}`);
  const tasks = only ? taskSet.tasks.filter((t) => only.includes(t.id)) : taskSet.tasks;

  const config = loadAgentConfig(process.env);
  // Every task sets its fault (null = pass-through), so the baseline set runs unchanged.
  const holder: { faults?: FaultInjectingKnowledgeBase } = {};
  const runtime = createAgentRuntime(config, {
    ...(think === undefined ? {} : { think }),
    wrapKnowledgeBase: (kb) => (holder.faults = faultInjectingKnowledgeBase(kb)).knowledgeBase,
  });
  const kbFaults = holder.faults;
  if (!kbFaults) throw new Error("KB fault wrapper was not installed");
  const hash = promptHash(runtime.deps.registry.definitions());

  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort(new Error("SIGINT")));

  console.log(
    `${tasks.length} task(s) × ${runs} run(s), model ${config.chatModel} (think ${runtime.think}), ` +
      `prompt ${hash}, tasks ${path.relative(ROOT, TASKS_FILE)}${values.record ? ", recording fixtures" : ""}\n`,
  );

  const records: Array<RunRecord & { answer: string | null; tools: string[] }> = [];
  try {
    if (values.record) await mkdir(FIXTURE_DIR, { recursive: true });

    for (let run = 0; run < runs && !controller.signal.aborted; run++) {
      for (const task of tasks) {
        if (controller.signal.aborted) break;
        kbFaults.setFault(task.kbFault ?? null);
        const model = recordingModel(runtime.deps.model);
        const registry = recordingRegistry(runtime.deps.registry);

        const result = await runAgent(
          { question: task.question, signal: controller.signal },
          { ...runtime.deps, model: model.model, registry: registry.registry },
        );
        const record = toRunRecord(task, run, result, registry.calls);
        records.push({
          ...record,
          answer: result.answer,
          tools: registry.calls.map(
            (c) => `${c.call.name}(${c.call.ok ? JSON.stringify(c.call.arguments) : "unparseable"}) → ${c.execution.outcome}`,
          ),
        });

        const failed = record.score.checks.filter((c) => !c.pass);
        console.log(
          `${task.id}${task.kbFault ? ` [${task.kbFault}]` : ""} #${run}: ${record.score.success ? "ok" : "FAIL"} — ${record.stopReason}, ` +
            `${record.steps} step(s), ${(record.durationMs / 1000).toFixed(1)} s, ${record.totalTokens} tokens` +
            (failed.length
              ? `; failed: ${failed.map((c) => (c.detail ? `${c.name} (${forTerminal(c.detail)})` : c.name)).join(", ")}`
              : ""),
        );

        if (values.record && run === 0 && result.stopReason !== "cancelled") {
          const fixture: AgentFixture = {
            version: AGENT_FIXTURE_VERSION,
            taskId: task.id,
            recordedAt: new Date().toISOString(),
            model: config.chatModel,
            think: runtime.think,
            promptHash: hash,
            limits: runtime.deps.limits,
            modelCalls: model.calls,
            toolCalls: registry.calls,
            verdict: record.score,
          };
          await writeFile(path.join(FIXTURE_DIR, `${task.id}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
        }
      }
    }
  } finally {
    await runtime.close();
  }

  const summary = summarize(records);
  console.log(`\n${JSON.stringify(summary, null, 2)}`);

  const label = [
    config.chatModel.replace(/[^\w.-]+/g, "_"),
    ...(think === undefined ? [] : [`think-${think}`]),
    ...(values.label ? [values.label.replace(/[^\w.-]+/g, "_")] : []),
  ].join("-");
  const createdAt = new Date().toISOString();
  const reportPath = path.join(REPORT_DIR, `${createdAt.replace(/[:.]/g, "-")}-agent-eval-${label}.json`);
  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(
    reportPath,
    `${JSON.stringify(
      {
        kind: "agent-eval",
        createdAt,
        model: config.chatModel,
        think: runtime.think,
        tasksFile: path.relative(ROOT, TASKS_FILE),
        taskSetVersion: taskSet.version,
        promptHash: hash,
        runsPerTask: runs,
        limits: runtime.deps.limits,
        interrupted: controller.signal.aborted,
        summary,
        perTask: perTask(records),
        records,
      },
      null,
      2,
    )}\n`,
  );
  console.log(`\nReport: ${path.relative(ROOT, reportPath)}`);
  if (controller.signal.aborted) process.exitCode = 130;
}

// Node exits when nothing holds the event loop, even with main() still pending — e.g. an
// awaited promise that no I/O or ref'd timer will ever settle (P8.8: a slow KB fault without
// a handle). Without this guard such a run ends silently with exit 0 and no report.
let finished = false;
process.once("beforeExit", () => {
  if (finished) return;
  console.error("Agent eval failed: the event loop emptied before the run finished (a promise that nothing will settle)");
  process.exitCode = 1;
});

main()
  .catch((error: unknown) => {
    console.error("Agent eval failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    finished = true;
  });
