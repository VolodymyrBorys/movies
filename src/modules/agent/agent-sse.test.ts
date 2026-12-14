import { describe, expect, it } from "vitest";
import { formatRunEvent, formatSseEvent } from "./agent-sse.ts";

describe("agent SSE framing", () => {
  it("one frame = event line + one data line + blank line", () => {
    expect(formatSseEvent("done", { answer: "a" })).toBe('event: done\ndata: {"answer":"a"}\n\n');
  });

  it("newlines in model text stay escaped inside the single data line", () => {
    const frame = formatRunEvent({ type: "delta", text: "line 1\n\nline 2" });
    expect(frame).toBe('event: delta\ndata: {"text":"line 1\\n\\nline 2"}\n\n');
    // Exactly one frame terminator: the text cannot end the event early or inject a new one.
    expect(frame.split("\n\n")).toHaveLength(2);
  });

  it("run events drop the type from the payload", () => {
    expect(formatRunEvent({ type: "tool", tool: "getMovie" })).toBe('event: tool\ndata: {"tool":"getMovie"}\n\n');
    expect(formatRunEvent({ type: "step", step: 2 })).toBe('event: step\ndata: {"step":2}\n\n');
  });
});
