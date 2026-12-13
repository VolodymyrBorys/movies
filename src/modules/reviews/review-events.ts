import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import {
  reviewStreamReadErrorsTotal,
  type ReviewStreamSessionOutcome,
} from "../../infrastructure/metrics.ts";
import type { ReviewJob } from "./review-jobs.controller.ts";
import type { ReviewStreamEntry } from "./review-stream.ts";

// GET /v1/review-events/:id (2026-12-13): live review text as Server-Sent Events.
//
// | event     | id        | data                    | meaning                                        |
// | --------- | --------- | ----------------------- | ---------------------------------------------- |
// | `attempt` | stream id | `{ attempt }`           | a generation attempt starts: reset the draft   |
// | `delta`   | stream id | `{ attempt, text }`     | next piece of draft text (untrusted model text) |
// | `done`    | —         | ReviewJob (as GET job)  | terminal job state from PostgreSQL; close      |
// | `error`   | —         | `{ code, message }`     | job gone (REVIEW_JOB_NOT_FOUND); close         |
//
// PostgreSQL decides the outcome: Redis only carries the draft. The job row is checked on
// every `end` entry and at least every dbCheckMs, so a lost `end` (Redis down) delays `done`
// by ≤ dbCheckMs instead of hanging the client. Drafts of an older attempt can arrive after a
// newer one started (lease takeover): the client keeps only the highest attempt.
//
// Reconnects: every draft frame carries the Redis entry id as the SSE `id`; EventSource sends
// it back as `Last-Event-ID` and the stream resumes after it (XRANGE with an exclusive start).
// The server closes each connection at capMs (an Envoy route timeout and the API's graceful
// shutdown need bounded requests); EventSource reconnects by itself. The client must close
// the EventSource after `done`/`error`, otherwise it reconnects and gets `done` again.
//
// Redis is polled (XRANGE, no BLOCK): a blocking read would hold the shared client's single
// connection and trip its 100 ms command timeout. LAB: simplified — one poll per open stream
// every pollMs; production with many viewers would multiplex all streams through one
// dedicated blocking XREAD connection (or pub/sub fan-out).

export const REVIEW_EVENTS_SETTINGS = Object.freeze({
  pollMs: 300,
  dbCheckMs: 5_000,
  capMs: 150_000,
  heartbeatMs: 15_000,
  /** Entries per XRANGE; a full page is followed by another read without sleeping. */
  readCount: 200,
  /** Reconnect delay hint for EventSource (`retry:` field). */
  retryMs: 3_000,
  /** Open streams per API process (each holds a connection and polls Redis). */
  maxConnections: 50,
});

export type ReviewEventsSettings = { readonly [K in keyof typeof REVIEW_EVENTS_SETTINGS]: number };

const TERMINAL_STATUSES: ReadonlySet<ReviewJob["status"]> = new Set(["succeeded", "failed", "superseded"]);

export function isTerminalJob(job: ReviewJob): boolean {
  return TERMINAL_STATUSES.has(job.status);
}

/** Redis stream ids only (`<ms>-<seq>`); anything else is ignored and the stream starts over. */
export function parseLastEventId(value: string | undefined): string | null {
  return value !== undefined && /^\d{1,20}-\d{1,20}$/.test(value) ? value : null;
}

/** One SSE frame. JSON on one `data:` line: JSON.stringify never emits a raw newline. */
export function formatReviewEvent(event: string, data: unknown, id?: string): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export const SSE_HEARTBEAT = ": ping\n\n";

export interface ReviewEventStreamDeps {
  getJob(jobId: string): Promise<ReviewJob | null>;
  /** Entries after `afterId` (exclusive; null = from the start). Throws when Redis fails. */
  readEntries(jobId: string, afterId: string | null, count: number): Promise<ReviewStreamEntry[]>;
  now(): number;
  logger: Logger;
}

export interface ReviewEventStreamRequest {
  jobId: string;
  /** Read before the response started (a missing job is a JSON 404, not a stream). */
  job: ReviewJob;
  lastEventId: string | null;
  write(frame: string): void;
  /** Aborted when the client disconnects or the API shuts down. */
  signal: AbortSignal;
  /** Why `signal` fired; asked only after it did. */
  abortOutcome(): Extract<ReviewStreamSessionOutcome, "client_closed" | "shutdown" | "cap">;
}

export type ReviewEventStreamOutcome = Exclude<ReviewStreamSessionOutcome, "busy">;

export async function runReviewEventStream(
  request: ReviewEventStreamRequest,
  deps: ReviewEventStreamDeps,
  settings: ReviewEventsSettings = REVIEW_EVENTS_SETTINGS,
): Promise<ReviewEventStreamOutcome> {
  const { jobId, write, signal } = request;
  let job = request.job;

  write(`retry: ${settings.retryMs}\n\n`);
  if (isTerminalJob(job)) {
    write(formatReviewEvent("done", job));
    return "done";
  }

  const startedAt = deps.now();
  let lastId = request.lastEventId;
  let lastDbCheckAt = startedAt;
  let lastWriteAt = startedAt;
  let readFailing = false;

  for (;;) {
    if (signal.aborted) return request.abortOutcome();
    if (deps.now() - startedAt >= settings.capMs) return "cap";

    let checkDb = deps.now() - lastDbCheckAt >= settings.dbCheckMs;
    let entries: ReviewStreamEntry[] = [];
    try {
      entries = await deps.readEntries(jobId, lastId, settings.readCount);
      readFailing = false;
    } catch (error: unknown) {
      // Degraded, not failed: the job row still brings `done`. One log line per outage.
      if (!readFailing) deps.logger.warn({ err: error, jobId }, "Live review text unavailable (Redis read failed)");
      readFailing = true;
      reviewStreamReadErrorsTotal.inc();
    }
    if (signal.aborted) return request.abortOutcome();

    for (const entry of entries) {
      lastId = entry.id;
      if (entry.type === "attempt") {
        write(formatReviewEvent("attempt", { attempt: entry.attempt }, entry.id));
      } else if (entry.type === "delta") {
        write(formatReviewEvent("delta", { attempt: entry.attempt, text: entry.text }, entry.id));
      } else {
        checkDb = true;
      }
    }
    if (entries.length > 0) lastWriteAt = deps.now();

    if (checkDb) {
      lastDbCheckAt = deps.now();
      try {
        const current = await deps.getJob(jobId);
        if (current === null) {
          write(formatReviewEvent("error", { code: "REVIEW_JOB_NOT_FOUND", message: "Review job not found" }));
          return "not_found";
        }
        job = current;
      } catch (error: unknown) {
        // PostgreSQL blip: keep the stream; the next check is dbCheckMs away.
        deps.logger.warn({ err: error, jobId }, "Review job check failed during live stream");
      }
      if (isTerminalJob(job)) {
        write(formatReviewEvent("done", job));
        return "done";
      }
    }

    if (deps.now() - lastWriteAt >= settings.heartbeatMs) {
      write(SSE_HEARTBEAT);
      lastWriteAt = deps.now();
    }

    if (entries.length < settings.readCount) {
      await sleep(settings.pollMs, undefined, { signal }).catch(() => undefined);
    }
  }
}
