import { describe, expect, it } from "vitest";
import { chunkMarkdown, type TextChunk } from "./chunker.ts";

function expectInvariants(
  text: string,
  chunks: readonly TextChunk[],
  targetChars: number,
): void {
  chunks.forEach((chunk, index) => {
    expect(chunk.chunkIndex).toBe(index);
    expect(chunk.content).toBe(text.slice(chunk.start, chunk.end));
    expect(chunk.content.length).toBeGreaterThan(0);
    expect(chunk.content.length).toBeLessThanOrEqual(targetChars);
    expect(chunk.content).toBe(chunk.content.trim());
  });
}

/** Every non-whitespace character of `text` lies in at least one chunk. */
function expectFullCoverage(text: string, chunks: readonly TextChunk[]): void {
  for (let i = 0; i < text.length; i += 1) {
    if (/\s/.test(text.charAt(i))) {
      continue;
    }
    const covered = chunks.some((c) => c.start <= i && i < c.end);
    expect(covered, `char ${i} (${text.charAt(i)}) not covered`).toBe(true);
  }
}

const sentence = (n: number): string =>
  `Sentence ${String(n).padStart(2, "0")} is here.`; // 25 chars

describe("chunkMarkdown", () => {
  it("returns no chunks for empty or whitespace-only text", () => {
    const options = { targetChars: 100, overlapChars: 0 };
    expect(chunkMarkdown("", options)).toEqual([]);
    expect(chunkMarkdown(" \n\n\t ", options)).toEqual([]);
  });

  it("keeps a short document as one trimmed chunk with exact offsets", () => {
    const text = "\n  Short text about WAL.  \n";
    const chunks = chunkMarkdown(text, { targetChars: 100, overlapChars: 10 });

    expect(chunks).toEqual([
      {
        chunkIndex: 0,
        content: "Short text about WAL.",
        start: 3,
        end: 24,
        heading: null,
      },
    ]);
  });

  it("never lets a chunk span two headings and records the section heading", () => {
    const text = "intro\n# Alpha\nalpha body\n## Beta ##\nbeta body\n";
    const chunks = chunkMarkdown(text, { targetChars: 1000, overlapChars: 0 });

    expect(chunks.map((c) => [c.content, c.heading])).toEqual([
      ["intro", null],
      ["# Alpha\nalpha body", "Alpha"],
      ["## Beta ##\nbeta body", "Beta"],
    ]);
    expectInvariants(text, chunks, 1000);
  });

  it("ignores heading-like lines inside fenced code blocks", () => {
    const text = "# Real\n```sh\n# not a heading\necho hi\n```\nafter\n";
    const chunks = chunkMarkdown(text, { targetChars: 1000, overlapChars: 0 });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.heading).toBe("Real");
  });

  it("prefers paragraph boundaries over sentence boundaries", () => {
    const paragraphA = `${sentence(1)} ${sentence(2)}`; // 51 chars
    const paragraphB = `${sentence(3)} ${sentence(4)}`;
    const text = `${paragraphA}\n\n${paragraphB}`;
    const chunks = chunkMarkdown(text, { targetChars: 60, overlapChars: 0 });

    expect(chunks.map((c) => c.content)).toEqual([paragraphA, paragraphB]);
  });

  it("splits a long paragraph at sentences, every chunk within targetChars", () => {
    const text = Array.from({ length: 20 }, (_, i) => sentence(i)).join(" ");
    const chunks = chunkMarkdown(text, { targetChars: 80, overlapChars: 0 });

    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) {
      expect(chunk.content.endsWith(".")).toBe(true);
    }
    expectInvariants(text, chunks, 80);
    expectFullCoverage(text, chunks);
    // overlap 0 → chunks are disjoint and ordered
    for (let i = 1; i < chunks.length; i += 1) {
      expect(chunks[i]?.start).toBeGreaterThanOrEqual(chunks[i - 1]?.end ?? 0);
    }
  });

  it("hard-cuts text without any whitespace", () => {
    const text = "x".repeat(250);
    const chunks = chunkMarkdown(text, { targetChars: 100, overlapChars: 0 });

    expect(chunks.map((c) => c.content.length)).toEqual([100, 100, 50]);
    expectInvariants(text, chunks, 100);
    expectFullCoverage(text, chunks);
  });

  it("repeats whole trailing sentences of the previous chunk within overlapChars", () => {
    const text = Array.from({ length: 12 }, (_, i) => sentence(i)).join(" ");
    const chunks = chunkMarkdown(text, { targetChars: 80, overlapChars: 30 });

    expect(chunks.length).toBeGreaterThan(3);
    for (let i = 1; i < chunks.length; i += 1) {
      const previous = chunks[i - 1];
      const current = chunks[i];
      if (previous === undefined || current === undefined) {
        throw new Error("unreachable");
      }
      // overlaps, by at most overlapChars, and still moves forward
      expect(current.start).toBeLessThan(previous.end);
      expect(previous.end - current.start).toBeLessThanOrEqual(30);
      expect(current.start).toBeGreaterThan(previous.start);
      expect(current.end).toBeGreaterThan(previous.end);
      // overlap is a whole sentence
      expect(current.content.startsWith("Sentence")).toBe(true);
    }
    expectInvariants(text, chunks, 80);
    expectFullCoverage(text, chunks);
  });

  it("does not overlap across sections", () => {
    const text = `# A\n${sentence(1)} ${sentence(2)} ${sentence(3)}\n# B\n${sentence(4)}`;
    const chunks = chunkMarkdown(text, { targetChars: 60, overlapChars: 30 });
    const firstOfB = chunks.find((c) => c.heading === "B");
    const lastOfA = chunks.filter((c) => c.heading === "A").at(-1);

    expect(firstOfB?.start).toBeGreaterThanOrEqual(lastOfA?.end ?? Infinity);
  });

  it("keeps invariants on a mixed markdown document", () => {
    const text = [
      "# Title",
      "",
      Array.from({ length: 8 }, (_, i) => sentence(i)).join(" "),
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "## Code",
      "```ts",
      "const x = 1; // " + "y".repeat(150),
      "```",
      "- item one",
      "- item two",
    ].join("\n");

    for (const [targetChars, overlapChars] of [
      [40, 0],
      [80, 20],
      [200, 50],
    ] as const) {
      const chunks = chunkMarkdown(text, { targetChars, overlapChars });
      expectInvariants(text, chunks, targetChars);
      expectFullCoverage(text, chunks);
    }
  });

  it("rejects invalid options", () => {
    expect(() => chunkMarkdown("x", { targetChars: 0, overlapChars: 0 })).toThrow(
      RangeError,
    );
    expect(() => chunkMarkdown("x", { targetChars: 1.5, overlapChars: 0 })).toThrow(
      RangeError,
    );
    expect(() => chunkMarkdown("x", { targetChars: 10, overlapChars: 10 })).toThrow(
      RangeError,
    );
    expect(() => chunkMarkdown("x", { targetChars: 10, overlapChars: -1 })).toThrow(
      RangeError,
    );
  });
});
