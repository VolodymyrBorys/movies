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
  const { question } = res.locals.validatedBody as AgentAskBody;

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
      { question, signal },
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
