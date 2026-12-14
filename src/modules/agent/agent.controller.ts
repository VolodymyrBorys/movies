import type { Request, Response } from "express";
import { loadAgentConfig } from "../../config/agent.ts";
import { logger } from "../../infrastructure/logger.ts";
import { agentBusyRejectionsTotal, agentRunsInFlight } from "../../infrastructure/metrics.ts";
import { shutdownSignal } from "../../infrastructure/shutdown-signal.ts";
import { createRequestSignal } from "../../utils/request-signal.ts";
import { moviesRepository } from "../movies/movies.repository.ts";
import { knowledgeBaseSearchService } from "../rag/knowledge-base-search.service.ts";
import { createAgentDependencies } from "./agent-factory.ts";
import { agentBusyError, agentRunToHttpError, toAgentAskResponse } from "./agent-http.ts";
import { runAgent } from "./agent-loop.ts";
import { ConcurrencyGate } from "./concurrency-gate.ts";
import type { AgentAskBody } from "./validation/agent-ask.ts";
import {
  AGENT_SSE_HEARTBEAT_MS,
  SSE_HEARTBEAT,
  formatRunEvent,
  formatSseEvent,
} from "./agent-sse.ts";

// POST /v1/agent/ask (P8.6): validation → rate limit (route `agent_ask`) → this handler →
// concurrency gate → bounded agent loop. Contract and status mapping: agent-http.ts.
//
// Config is read at import, like the other config modules: a bad AGENT_* value fails the
// API at startup, not on the first request. The chat client is lazy (no connection until a
// request), so the API starts without Ollama; requests then get 503 DEPENDENCY_UNAVAILABLE.

const config = loadAgentConfig(process.env);

// LAB: simplified — movie tools read through the repository (list summaries are not
// cached; the API list cache keys a different query). Fine for a few agent calls a minute.
const deps = createAgentDependencies(config, {
  knowledgeBase: knowledgeBaseSearchService,
  movies: moviesRepository,
});

const gate = new ConcurrencyGate(config.maxConcurrent);

/** A busy client should come back after about one run (P8.5: p50 24 s). */
const BUSY_RETRY_AFTER_SECONDS = 15;

/**
 * The loop enforces AGENT_DEADLINE_MS itself (→ stopReason "deadline"); the request deadline
 * is a safety net above it, so the loop's stop reason, not a bare abort, decides normally.
 */
const REQUEST_DEADLINE_MARGIN_MS = 5_000;

export const askAgent = async (req: Request, res: Response) => {
  const { question, think } = res.locals.validatedBody as AgentAskBody;

  const release = gate.tryAcquire();
  if (!release) {
    agentBusyRejectionsTotal.inc();
    res.setHeader("Retry-After", String(BUSY_RETRY_AFTER_SECONDS));
    throw agentBusyError();
  }
  agentRunsInFlight.inc();

  try {
    const signal = createRequestSignal(res, {
      timeoutMs: config.deadlineMs + REQUEST_DEADLINE_MARGIN_MS,
      shutdownSignal,
    });

    const result = await runAgent(
      { question, signal, ...(think === undefined ? {} : { think }) },
      { ...deps, log: logger.child({ component: "agent", requestId: String(req.id) }) },
    );

    const error = agentRunToHttpError(result, signal);
    if (error) throw error;

    res.status(200).json(toAgentAskResponse(result, deps.model.model));
  } finally {
    release();
    agentRunsInFlight.dec();
  }
};

/**
 * POST /v1/agent/ask/stream (2026-12-13): the same run as askAgent, streamed as SSE
 * (format: agent-sse.ts). Gate and errors before the stream starts behave exactly like
 * askAgent (JSON + status); afterwards outcomes travel as `done` / `error` events.
 *
 * LAB: simplified — a run that fails after the 200 status line is counted as 200 in
 * http_requests_total; its real outcome is in agent_runs_total{stop_reason} and the log line.
 */
export const askAgentStream = async (req: Request, res: Response) => {
  const { question, think } = res.locals.validatedBody as AgentAskBody;

  const release = gate.tryAcquire();
  if (!release) {
    agentBusyRejectionsTotal.inc();
    res.setHeader("Retry-After", String(BUSY_RETRY_AFTER_SECONDS));
    throw agentBusyError();
  }
  agentRunsInFlight.inc();

  const signal = createRequestSignal(res, {
    timeoutMs: config.deadlineMs + REQUEST_DEADLINE_MARGIN_MS,
    shutdownSignal,
  });

  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    // Proxies that buffer by default (nginx) must pass chunks through.
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  // After a disconnect there is nobody to write to; the loop stops on the aborted signal.
  const write = (frame: string): void => {
    if (!res.destroyed && !res.writableEnded) res.write(frame);
  };
  const heartbeat = setInterval(() => write(SSE_HEARTBEAT), AGENT_SSE_HEARTBEAT_MS);

  try {
    const result = await runAgent(
      {
        question,
        signal,
        onEvent: (event) => write(formatRunEvent(event)),
        ...(think === undefined ? {} : { think }),
      },
      { ...deps, log: logger.child({ component: "agent", requestId: String(req.id) }) },
    );

    const error = agentRunToHttpError(result, signal);
    if (error === null) {
      write(formatSseEvent("done", toAgentAskResponse(result, deps.model.model).data));
    } else {
      // Same log levels as errorHandler would use for the JSON endpoint.
      if (error.statusCode >= 500) req.log.error({ err: error, code: error.code }, error.message);
      else req.log.warn({ err: error, code: error.code }, error.message);
      write(formatSseEvent("error", { code: error.code, message: error.message }));
    }
  } catch (error: unknown) {
    req.log.error({ err: error }, "Agent stream failed");
    write(formatSseEvent("error", { code: "INTERNAL_ERROR", message: "Internal server error" }));
  } finally {
    clearInterval(heartbeat);
    release();
    agentRunsInFlight.dec();
    if (!res.writableEnded) res.end();
  }
};
