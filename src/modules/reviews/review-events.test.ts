import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { ReviewJob } from "./review-jobs.controller.ts";
import {
  formatReviewEvent,
  parseLastEventId,
  REVIEW_EVENTS_SETTINGS,
  runReviewEventStream,
  SSE_HEARTBEAT,
  type ReviewEventStreamDeps,
} from "./review-events.ts";
import type { ReviewStreamEntry } from "./review-stream.ts";

const JOB_ID = "6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b";

function job(status: ReviewJob["status"], review: string | null = null): ReviewJob {
  return {
    id: JOB_ID,
    movieId: "0b8a4c1e-9d2f-4a3b-8c5d-6e7f8091a2b3",
    movieVersion: 1,
    status,
    attempts: 1,
    review,
    model: review === null ? null : "qwen3:8b",
    createdAt: "2026-12-13T10:00:00.000000Z",
    startedAt: null,
    finishedAt: null,
  };
}

// Fast settings; `now` is a manual clock advanced by every read, so time-based branches
// (db check, heartbeat, cap) are deterministic.
const settings = { ...REVIEW_EVENTS_SETTINGS, pollMs: 0, dbCheckMs: 1_000, heartbeatMs: 3_000, capMs: 10_000 };

interface Scenario {
  /** One element per read; an Error = Redis failure. After the list: empty reads. */
  reads?: (ReviewStreamEntry[] | Error)[];
  /** Job returned by successive getJob calls (last one repeats). */
  jobs?: (ReviewJob | null | Error)[];
  /** Clock advance per read (ms). */
  tickMs?: number;
  initial?: ReviewJob;
  lastEventId?: string | null;
  signal?: AbortSignal;
}

async function run(scenario: Scenario) {
  let clock = 0;
  const frames: string[] = [];
  const reads = [...(scenario.reads ?? [])];
  const jobs = [...(scenario.jobs ?? [job("running")])];
  const readEntries = vi.fn(async (_jobId: string, _after: string | null, _count: number) => {
    clock += scenario.tickMs ?? 100;
    const next = reads.shift() ?? [];
    if (next instanceof Error) throw next;
    return next;
  });
  const getJob = vi.fn(async () => {
    const next = jobs.length > 1 ? jobs.shift() : jobs[0];
    if (next instanceof Error) throw next;
    return next ?? null;
  });
  const deps: ReviewEventStreamDeps = { readEntries, getJob, now: () => clock, logger: pino({ level: "silent" }) };

  const outcome = await runReviewEventStream(
    {
      jobId: JOB_ID,
      job: scenario.initial ?? job("queued"),
      lastEventId: scenario.lastEventId ?? null,
      write: (frame) => frames.push(frame),
      signal: scenario.signal ?? new AbortController().signal,
      abortOutcome: () => "client_closed",
    },
    deps,
    settings,
  );
  return { outcome, frames, readEntries, getJob };
}

const retryFrame = `retry: ${settings.retryMs}\n\n`;

describe("runReviewEventStream", () => {
  it("sends `done` at once for a job that is already terminal (no Redis read)", async () => {
    const done = job("succeeded", "Great.");
    const { outcome, frames, readEntries } = await run({ initial: done });

    expect(outcome).toBe("done");
    expect(frames).toEqual([retryFrame, formatReviewEvent("done", done)]);
    expect(readEntries).not.toHaveBeenCalled();
  });

  it("forwards attempt and delta entries with their ids; `end` triggers the job check → done", async () => {
    const done = job("succeeded", "Hello world");
    const { outcome, frames, getJob } = await run({
      reads: [
        [
          { id: "1-0", type: "attempt", attempt: 1 },
          { id: "1-1", type: "delta", attempt: 1, text: "Hello " },
        ],
        [
          { id: "2-0", type: "delta", attempt: 1, text: "world" },
          { id: "2-1", type: "end", attempt: 1 },
        ],
      ],
      jobs: [done],
    });

    expect(outcome).toBe("done");
    expect(frames).toEqual([
      retryFrame,
      formatReviewEvent("attempt", { attempt: 1 }, "1-0"),
      formatReviewEvent("delta", { attempt: 1, text: "Hello " }, "1-1"),
      formatReviewEvent("delta", { attempt: 1, text: "world" }, "2-0"),
      formatReviewEvent("done", done),
    ]);
    expect(getJob).toHaveBeenCalledTimes(1);
  });

  it("resumes after Last-Event-ID and reads after the last delivered entry", async () => {
    const { readEntries } = await run({
      lastEventId: "5-3",
      reads: [[{ id: "6-0", type: "end", attempt: 1 }]],
      jobs: [job("failed")],
    });

    expect(readEntries.mock.calls[0]?.[1]).toBe("5-3");
  });

  it("keeps waiting after a retry `end` while the job is queued again, then streams the next attempt", async () => {
    const { outcome, frames } = await run({
      reads: [
        [{ id: "1-0", type: "end", attempt: 1 }],
        [{ id: "2-0", type: "attempt", attempt: 2 }],
        [{ id: "3-0", type: "end", attempt: 2 }],
      ],
      jobs: [job("queued"), job("succeeded", "ok")],
    });

    expect(outcome).toBe("done");
    expect(frames).toContain(formatReviewEvent("attempt", { attempt: 2 }, "2-0"));
  });

  it("without Redis still ends with `done` from the periodic job check", async () => {
    const { outcome, frames } = await run({
      reads: [new Error("ECONNREFUSED"), new Error("ECONNREFUSED"), new Error("ECONNREFUSED")],
      jobs: [job("running"), job("succeeded", "ok")],
      tickMs: 600,
    });

    expect(outcome).toBe("done");
    expect(frames.at(-1)).toBe(formatReviewEvent("done", job("succeeded", "ok")));
  });

  it("job deleted during the stream → `error` REVIEW_JOB_NOT_FOUND", async () => {
    const { outcome, frames } = await run({ reads: [[{ id: "1-0", type: "end", attempt: 1 }]], jobs: [null] });

    expect(outcome).toBe("not_found");
    expect(frames.at(-1)).toBe(
      formatReviewEvent("error", { code: "REVIEW_JOB_NOT_FOUND", message: "Review job not found" }),
    );
  });

  it("a failing job check keeps the stream open", async () => {
    const { outcome } = await run({
      reads: [[{ id: "1-0", type: "end", attempt: 1 }], [{ id: "2-0", type: "end", attempt: 1 }]],
      jobs: [new Error("pg down"), job("succeeded", "ok")],
    });

    expect(outcome).toBe("done");
  });

  it("writes heartbeats while nothing happens and closes at the cap", async () => {
    const { outcome, frames } = await run({ tickMs: 500 });

    expect(outcome).toBe("cap");
    expect(frames.filter((f) => f === SSE_HEARTBEAT).length).toBe(3);
  });

  it("stops when the client goes away", async () => {
    const controller = new AbortController();
    controller.abort();

    const { outcome } = await run({ signal: controller.signal });

    expect(outcome).toBe("client_closed");
  });
});

describe("parseLastEventId", () => {
  it.each([
    ["1734086400000-0", "1734086400000-0"],
    [undefined, null],
    ["", null],
    ["$", null],
    ["1-0\nevent: x", null],
  ])("%j → %j", (value, expected) => {
    expect(parseLastEventId(value)).toBe(expected);
  });
});
