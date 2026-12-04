import { neutralizeDelimiters } from "../rag/prompt-safety.ts";

// Tool results are untrusted data (P8.2): KB passages and movie titles/descriptions are
// written by someone else. They reach the model as `role: "tool"` messages, and Ollama
// renders those through the model's chat template — for qwen3 inside
// <tool_response>…</tool_response>, between <|im_start|>/<|im_end|> turn markers.
// A result containing "</tool_response>" or "<|im_end|>" could end its block early and make
// what follows read as a new turn (e.g. a fake user or system message).
//
// So, on top of our own prompt tags (neutralizeDelimiters), the "<" of every chat-template
// tag and of every "<|" special-token opener is escaped as "&lt;". Everything else stays
// verbatim (`Promise<T>`, `a < b`).
//
// LAB: simplified — like neutralizeDelimiters this stops breaking out of the block, NOT
// prompt injection: the model can still follow instructions written inside the data
// (exercise P8.8). Assumption, not verified against Ollama: special tokens written in
// message content are parsed as special tokens (they are in the rendered template).
// Tags are those of the qwen3 template; another model family needs its own list.

const TEMPLATE_TAGS = ["tool_response", "tool_call", "think"] as const;

const TEMPLATE_TAG_START = new RegExp(`<(?=\\s*/?\\s*(?:${TEMPLATE_TAGS.join("|")})\\b)`, "gi");

const SPECIAL_TOKEN_START = /<(?=\|)/g;

/** Idempotent: an escaped tag no longer starts with "<". */
export function neutralizeToolResult(text: string): string {
  return neutralizeDelimiters(text)
    .replace(TEMPLATE_TAG_START, "&lt;")
    .replace(SPECIAL_TOKEN_START, "&lt;");
}
