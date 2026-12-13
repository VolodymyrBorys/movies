import type { Logger } from "pino";
import { reviewStreamPublishTotal } from "../../infrastructure/metrics.ts";

// Live review text (2026-12-13): the worker appends the text of the running generation to a
// Redis Stream per job; the API replays and tails it as SSE (review-events.ts). PostgreSQL
// stays the source of truth: the stream is a best-effort preview, and the final review, its
// status and errors always come from `review_jobs`.
//
// One stream per job: key `reviews:stream:{jobId}`. Entry fields (all strings):
//   type=attempt attempt=N          a generation attempt starts — readers reset the draft
//   type=delta   attempt=N text=…   next piece of text of attempt N (untrusted model output)
//   type=end     attempt=N          the attempt finished (any outcome) — readers ask PostgreSQL
//
// Bounded because Redis runs with `noeviction` (P4.4: one Redis for cache + rate limiter; a
// full Redis rejects writes instead of evicting): every append trims to ≈MAXLEN entries and
// refreshes a TTL, so an abandoned stream disappears and a runaway one stays small.
// Writes never fail a generation: no Redis = no live text, the job itself is unaffected.

export const REVIEW_STREAM_SETTINGS = Object.freeze({
  /** A stream with no append for this long is deleted (covers retries 10 s / 1 m / 5 m). */
  ttlSeconds: 3600,
  /** Approximate trim (`MAXLEN ~`): ≈5 attempts × ~70 entries fit with room to spare. */
  maxLen: 2000,
  /** Deltas are batched: one append per flushMs or per flushChars, whichever comes first. */
  flushMs: 100,
  flushChars: 64,
});

export function reviewStreamKey(jobId: string): string {
  return `reviews:stream:${jobId}`;
}

export type ReviewStreamEntry =
  | { id: string; type: "attempt"; attempt: number }
  | { id: string; type: "delta"; attempt: number; text: string }
  | { id: string; type: "end"; attempt: number };

/** Entry fields as written; null for anything this version did not write. */
export function parseReviewStreamEntry(
  id: string,
  fields: Readonly<Record<string, string>>,
): ReviewStreamEntry | null {
  const attempt = Number(fields["attempt"]);
  if (!Number.isInteger(attempt) || attempt < 1) return null;

  switch (fields["type"]) {
    case "attempt":
      return { id, type: "attempt", attempt };
    case "end":
      return { id, type: "end", attempt };
    case "delta": {
      const text = fields["text"];
      return typeof text === "string" ? { id, type: "delta", attempt, text } : null;
    }
    default:
      return null;
  }
}

/** The Redis side of the writer; RedisReviewStreamSink in production, a fake in unit tests. */
export interface ReviewStreamSink {
  /** false while disconnected: appends are skipped, not queued. */
  readonly isReady: boolean;
  append(key: string, fields: Record<string, string>): Promise<void>;
}

/** Minimal surface of a node-redis client used by the sink. */
export interface ReviewStreamRedisClient {
  readonly isReady: boolean;
  multi(): {
    xAdd(
      key: string,
      id: string,
      fields: Record<string, string>,
      options: { TRIM: { strategy: "MAXLEN"; strategyModifier: "~"; threshold: number } },
    ): unknown;
    expire(key: string, seconds: number): unknown;
    exec(): Promise<unknown>;
  };
}

/** XADD (trim ≈MAXLEN) + EXPIRE in one MULTI: no stream without a TTL. */
export class RedisReviewStreamSink implements ReviewStreamSink {
  private readonly client: ReviewStreamRedisClient;

  constructor(client: ReviewStreamRedisClient) {
    this.client = client;
  }

  get isReady(): boolean {
    return this.client.isReady;
  }

  async append(key: string, fields: Record<string, string>): Promise<void> {
    const multi = this.client.multi();
    multi.xAdd(key, "*", fields, {
      TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: REVIEW_STREAM_SETTINGS.maxLen },
    });
    multi.expire(key, REVIEW_STREAM_SETTINGS.ttlSeconds);
    await multi.exec();
  }
}

/**
 * Text of one generation attempt. Appends run one after another (a promise chain), so entries
 * keep their order; each is bounded by the client's command timeout (100 ms). Never throws.
 */
export class ReviewStreamWriter {
  private readonly key: string;
  private readonly attempt: string;
  private readonly sink: ReviewStreamSink;
  private readonly logger: Logger;
  private buffer = "";
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private warned = false;
  private ended = false;

  constructor(jobId: string, attempt: number, sink: ReviewStreamSink, logger: Logger) {
    this.key = reviewStreamKey(jobId);
    this.attempt = String(attempt);
    this.sink = sink;
    this.logger = logger;
    this.enqueue({ type: "attempt", attempt: this.attempt });
  }

  /** Generator callback: called with every text piece the model produces. */
  readonly onDelta = (text: string): void => {
    if (this.ended || text === "") return;
    this.buffer += text;
    if (this.buffer.length >= REVIEW_STREAM_SETTINGS.flushChars) {
      this.flush();
    } else if (this.timer === null) {
      this.timer = setTimeout(() => this.flush(), REVIEW_STREAM_SETTINGS.flushMs);
    }
  };

  /** After the job row is updated (any outcome): flush the rest, write `end`, wait for both. */
  async end(): Promise<void> {
    if (this.ended) return this.chain;
    this.flush();
    this.ended = true;
    this.enqueue({ type: "end", attempt: this.attempt });
    return this.chain;
  }

  private flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer === "") return;
    const text = this.buffer;
    this.buffer = "";
    this.enqueue({ type: "delta", attempt: this.attempt, text });
  }

  private enqueue(fields: Record<string, string>): void {
    this.chain = this.chain.then(() => this.append(fields));
  }

  private async append(fields: Record<string, string>): Promise<void> {
    if (!this.sink.isReady) {
      reviewStreamPublishTotal.inc({ outcome: "skipped" });
      return;
    }
    try {
      await this.sink.append(this.key, fields);
      reviewStreamPublishTotal.inc({ outcome: "ok" });
    } catch (error: unknown) {
      reviewStreamPublishTotal.inc({ outcome: "error" });
      // One line per attempt, not per delta: a Redis outage would otherwise flood the log.
      if (!this.warned) {
        this.warned = true;
        this.logger.warn({ err: error }, "Review stream append failed; live text incomplete");
      }
    }
  }
}

/** Opens one writer per claimed attempt (review handler). */
export interface ReviewStreamPublisher {
  open(jobId: string, attempt: number): ReviewStreamWriter;
}

export function createReviewStreamPublisher(sink: ReviewStreamSink, logger: Logger): ReviewStreamPublisher {
  return {
    open: (jobId, attempt) => new ReviewStreamWriter(jobId, attempt, sink, logger),
  };
}
