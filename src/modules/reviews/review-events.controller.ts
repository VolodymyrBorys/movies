import type { Request, Response } from "express";
import { REDIS } from "../../infrastructure/redis.ts";
import {
  reviewStreamConnections,
  reviewStreamSessionsTotal,
} from "../../infrastructure/metrics.ts";
import { shutdownSignal } from "../../infrastructure/shutdown-signal.ts";
import { AppError } from "../../utils/errors.ts";
import {
  createRequestSignal,
  RequestDeadlineExceededError,
  ServerShuttingDownError,
} from "../../utils/request-signal.ts";
import { logger } from "../../infrastructure/logger.ts";
import { ConcurrencyGate } from "../agent/concurrency-gate.ts";
import {
  parseLastEventId,
  REVIEW_EVENTS_SETTINGS,
  runReviewEventStream,
  type ReviewEventStreamDeps,
} from "./review-events.ts";
import { reviewJobsRepository } from "./review-jobs.repository.ts";
import { toReviewJob } from "./review-jobs.controller.ts";
import { parseReviewStreamEntry, reviewStreamKey, type ReviewStreamEntry } from "./review-stream.ts";
import type { ReviewJobIdParams } from "./validation/review-job-id-params.ts";

// LAB: simplified — per-process cap (like the agent gate): replicas × maxConnections overall.
const gate = new ConcurrencyGate(REVIEW_EVENTS_SETTINGS.maxConnections);
const BUSY_RETRY_AFTER_SECONDS = 5;

async function readEntries(
  jobId: string,
  afterId: string | null,
  count: number,
): Promise<ReviewStreamEntry[]> {
  // `(id` = exclusive start (Redis ≥ 6.2): resume strictly after the last delivered entry.
  const reply = await REDIS.client.xRange(
    reviewStreamKey(jobId),
    afterId === null ? "-" : `(${afterId}`,
    "+",
    { COUNT: count },
  );
  const entries: ReviewStreamEntry[] = [];
  for (const { id, message } of reply ?? []) {
    const entry = parseReviewStreamEntry(id, message as Record<string, string>);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

const deps: ReviewEventStreamDeps = {
  getJob: async (jobId) => {
    const row = await reviewJobsRepository.getJobById(jobId);
    return row === null ? null : toReviewJob(row);
  },
  readEntries,
  now: () => performance.now(),
  logger: logger.child({ component: "review-events" }),
};

/**
 * GET /v1/review-events/:id — live review text as SSE (format: review-events.ts). Errors
 * before the stream starts are JSON with their status: 401/403 (protect), 400 (id), 404 (no
 * job), 503 REVIEW_STREAM_BUSY + Retry-After.
 *
 * LAB: simplified — http_requests_total/duration count the whole stream as one 200 request
 * (up to capMs long); the session outcome is in review_stream_sessions_total.
 */
export const streamReviewEvents = async (req: Request, res: Response) => {
  const { id } = res.locals.validatedParams as ReviewJobIdParams;

  const release = gate.tryAcquire();
  if (!release) {
    reviewStreamSessionsTotal.inc({ outcome: "busy" });
    res.setHeader("Retry-After", String(BUSY_RETRY_AFTER_SECONDS));
    throw new AppError("Too many live review streams, retry later", {
      code: "REVIEW_STREAM_BUSY",
      statusCode: 503,
      retryable: true,
      expose: true,
    });
  }

  try {
    const row = await reviewJobsRepository.getJobById(id);
    if (row === null) {
      reviewStreamSessionsTotal.inc({ outcome: "not_found" });
      res.status(404).json({ error: { code: "REVIEW_JOB_NOT_FOUND", message: "Review job not found" } });
      return;
    }

    // Safety net only: the loop ends itself at capMs.
    const signal = createRequestSignal(res, {
      timeoutMs: REVIEW_EVENTS_SETTINGS.capMs + 10_000,
      shutdownSignal,
    });

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      // Proxies that buffer by default (nginx) must pass chunks through.
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    reviewStreamConnections.inc();

    try {
      const outcome = await runReviewEventStream(
        {
          jobId: id,
          job: toReviewJob(row),
          lastEventId: parseLastEventId(req.get("Last-Event-ID")),
          write: (frame) => {
            if (!res.destroyed && !res.writableEnded) res.write(frame);
          },
          signal,
          abortOutcome: () => {
            if (signal.reason instanceof ServerShuttingDownError) return "shutdown";
            if (signal.reason instanceof RequestDeadlineExceededError) return "cap";
            return "client_closed";
          },
        },
        deps,
      );
      reviewStreamSessionsTotal.inc({ outcome });
    } finally {
      reviewStreamConnections.dec();
      if (!res.writableEnded) res.end();
    }
  } finally {
    release();
  }
};
