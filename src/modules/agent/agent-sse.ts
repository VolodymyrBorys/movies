import type { AgentRunEvent } from "./agent-loop.ts";

// Wire format of POST /v1/agent/ask/stream (2026-12-13): Server-Sent Events framing
// (text/event-stream) over a POST response, read by the UI with fetch + a stream reader
// (EventSource can only GET, and the question must not go into a URL).
//
// | event   | data                                  | meaning                                        |
// | ------- | ------------------------------------- | ---------------------------------------------- |
// | `step`  | `{ step }`                            | a model call starts (also a retry): reset the draft text |
// | `tool`  | `{ tool }` (fixed label)              | a tool runs now                                |
// | `delta` | `{ text }`                            | next piece of answer text (untrusted)          |
// | `done`  | AgentAskResponse.data                 | final outcome; its `answer` replaces the draft |
// | `error` | `{ code, message }` (fixed strings)   | the run failed after the stream started        |
//
// Errors BEFORE the first byte (auth, validation, rate limit, AGENT_BUSY) are ordinary JSON
// error responses with their status code. `: ping` comment lines keep idle proxies from
// closing the connection while the model thinks.

export type AgentSseEventName = AgentRunEvent["type"] | "done" | "error";

export const AGENT_SSE_HEARTBEAT_MS = 15_000;

/** One SSE frame. JSON on one `data:` line: JSON.stringify never emits a raw newline. */
export function formatSseEvent(event: AgentSseEventName, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** The run event as a frame; the payload is the event without its `type`. */
export function formatRunEvent(event: AgentRunEvent): string {
  const { type, ...data } = event;
  return formatSseEvent(type, data);
}

export const SSE_HEARTBEAT = ": ping\n\n";
