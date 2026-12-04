// Domain errors of the agent (P8). Not coupled to HTTP or the CLI.
//
// Cancellation is NOT an error type here (same rule as rag.errors.ts): when the caller's
// signal aborts, the client rethrows what fetch threw and the caller decides by
// `signal.reason` (deadline vs client disconnect vs shutdown).

// Kinds (agent-labels.ts): http = non-2xx from Ollama; timeout = the per-turn timeout fired;
// unavailable = connection refused / reset (Ollama not running); invalid_response = 2xx with a
// body we can't use.
import type { AgentModelErrorKind } from "./agent-labels.ts";

export type { AgentModelErrorKind };

/** The chat model call failed or returned something unusable. */
export class AgentModelError extends Error {
  readonly kind: AgentModelErrorKind;
  /** true: transient (5xx, 429, network, timeout) — a retry may succeed. */
  readonly retryable: boolean;
  readonly status: number | undefined;

  constructor(
    kind: AgentModelErrorKind,
    message: string,
    options: { retryable: boolean; status?: number; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = "AgentModelError";
    this.kind = kind;
    this.retryable = options.retryable;
    this.status = options.status;
  }
}
