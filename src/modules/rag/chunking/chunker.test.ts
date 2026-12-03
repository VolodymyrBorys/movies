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

  it("joins a heading without body to the next section (no heading-only chunks)", () => {
    const text = "# Doc\n\n## Summary\n\n### Detail\ndetail body\n## Next\nnext body\n";
    const chunks = chunkMarkdown(text, { targetChars: 1000, overlapChars: 0 });

    expect(chunks.map((c) => [c.content, c.heading])).toEqual([
      ["# Doc\n\n## Summary\n\n### Detail\ndetail body", "Detail"],
      ["## Next\nnext body", "Next"],
    ]);
    expectInvariants(text, chunks, 1000);
    expectFullCoverage(text, chunks);
  });

  it("keeps a heading without body at the end of the document", () => {
    const text = "# A\nalpha body\n## Trailing\n";
    const chunks = chunkMarkdown(text, { targetChars: 1000, overlapChars: 0 });

    expect(chunks.map((c) => c.content)).toEqual(["# A\nalpha body", "## Trailing"]);
  });

  it("merges a section shorter than minChars into the next one", () => {
    const text = `# Runbooks\nEach: what it means.\n# Alert\n${sentence(1)} ${sentence(2)}`;

    const off = chunkMarkdown(text, { targetChars: 200, overlapChars: 0 });
    expect(off.map((c) => c.heading)).toEqual(["Runbooks", "Alert"]);

    const on = chunkMarkdown(text, { targetChars: 200, overlapChars: 0, minChars: 40 });
    expect(on).toHaveLength(1);
    expect(on[0]?.content).toBe(text);
    expect(on[0]?.heading).toBe("Alert");
  });

  it("extends a section tail shorter than minChars backwards, within targetChars", () => {
    // 7 sentences, 3 fit in 80 chars → chunks [0–2] [3–5] [6]: a 25-char tail.
    const text = Array.from({ length: 7 }, (_, i) => sentence(i)).join(" ");

    const off = chunkMarkdown(text, { targetChars: 80, overlapChars: 0 });
    expect(off.at(-1)?.content).toBe(sentence(6));

    const on = chunkMarkdown(text, { targetChars: 80, overlapChars: 0, minChars: 40 });
    expect(on.map((c) => c.content)).toEqual([
      `${sentence(0)} ${sentence(1)} ${sentence(2)}`,
      `${sentence(3)} ${sentence(4)} ${sentence(5)}`,
      `${sentence(5)} ${sentence(6)}`, // one whole piece back is enough
    ]);
    expectInvariants(text, on, 80);
    expectFullCoverage(text, on);
  });

  it("never extends a tail past targetChars", () => {
    const options = { targetChars: 80, overlapChars: 0, minChars: 80 };

    // targetChars binds: pieces "abcd.\n\n" (7) + 70-char paragraph + "\n\n" (72) fit in 80;
    // the 10-char tail plus the paragraph before it (82) would not → the tail stays short.
    const byTarget = `abcd.\n\n${"w".repeat(69)}.\n\nShort end.`;
    const chunksByTarget = chunkMarkdown(byTarget, options);
    expect(chunksByTarget.map((c) => c.content.length)).toEqual([77, 10]);
    expectInvariants(byTarget, chunksByTarget, 80);

    // One large piece before the tail.
    const byStart = `${"w".repeat(74)}.\n\nShort end.`;
    const chunksByStart = chunkMarkdown(byStart, options);
    expect(chunksByStart.map((c) => c.content.length)).toEqual([75, 10]);
    expectInvariants(byStart, chunksByStart, 80);

    // A single-chunk section has nothing to extend into.
    expect(
      chunkMarkdown("tiny", { targetChars: 80, overlapChars: 0, minChars: 80 }).map(
        (c) => c.content,
      ),
    ).toEqual(["tiny"]);
  });

  it("keeps a heading with the start of a body paragraph that fills targetChars alone", () => {
    // The 79-char table fits in 80 alone, not after "## Modes\n\n" (10 chars).
    const rows = ["| a | b |", "|---|---|", "| 1 | 2 |", "| 3 | 4 |", "| 5 | 6 |", "| 7 | 8 |", "| 9 | 0 |", "| x | y |"];
    const text = `## Modes\n\n${rows.join("\n")}`;

    const off = chunkMarkdown(text, { targetChars: 80, overlapChars: 0 });
    expect(off.map((c) => c.content)).toEqual(["## Modes", rows.join("\n")]);

    const on = chunkMarkdown(text, { targetChars: 80, overlapChars: 0, minChars: 20 });
    expect(on[0]?.content.startsWith("## Modes\n\n| a | b |")).toBe(true);
    expect(on.every((c) => c.content.length >= 20)).toBe(true);
    expectInvariants(text, on, 80);
    expectFullCoverage(text, on);
  });

  it("keeps invariants with minChars and overlap on a mixed document", () => {
    const text = [
      "# Title",
      "",
      "## Empty",
      "### Small",
      "one line",
      "### Body",
      Array.from({ length: 9 }, (_, i) => sentence(i)).join(" "),
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "tail.",
    ].join("\n");

    for (const [targetChars, overlapChars, minChars] of [
      [40, 0, 40],
      [80, 20, 30],
      [200, 50, 100],
    ] as const) {
      const chunks = chunkMarkdown(text, { targetChars, overlapChars, minChars });
      expectInvariants(text, chunks, targetChars);
      expectFullCoverage(text, chunks);
      for (let i = 1; i < chunks.length; i += 1) {
        expect(chunks[i]?.start).toBeGreaterThan(chunks[i - 1]?.start ?? Infinity);
      }
    }
  });

  describe("table-aware mode (tableRows)", () => {
    const header = "| Situation | Behaviour |\n|---|---|";
    const rows = ["| broker down | retry |", "| alarm | stop claiming |", "| version changed | superseded |"];
    const table = `${header}\n${rows.join("\n")}`;

    it("chunks table rows apart from the text, header on continuation chunks", () => {
      const text = `## Failure modes\nIntro paragraph before the table.\n\n${table}\n\nText after the table.\n`;
      const chunks = chunkMarkdown(text, { targetChars: 500, overlapChars: 50, tableRows: 1 });

      expect(chunks.map((c) => [c.content, c.tableHeader, c.heading])).toEqual([
        ["## Failure modes\nIntro paragraph before the table.", undefined, "Failure modes"],
        [`${header}\n${rows[0]}`, undefined, "Failure modes"],
        [rows[1], header, "Failure modes"],
        [rows[2], header, "Failure modes"],
        ["Text after the table.", undefined, "Failure modes"],
      ]);
      expectInvariants(text, chunks, 500);
      expectFullCoverage(text, chunks);
    });

    it("packs up to tableRows rows and keeps headings directly above the table", () => {
      const text = `# Doc\n\n## Modes\n\n${table}`;
      const chunks = chunkMarkdown(text, { targetChars: 500, overlapChars: 0, tableRows: 2 });

      expect(chunks.map((c) => [c.content, c.tableHeader])).toEqual([
        [`# Doc\n\n## Modes\n\n${header}\n${rows[0]}\n${rows[1]}`, undefined],
        [rows[2], header],
      ]);
    });

    it("bounds a table chunk by targetChars as well as by tableRows", () => {
      const chunks = chunkMarkdown(table, { targetChars: 60, overlapChars: 0, tableRows: 3 });

      expect(chunks.map((c) => c.content)).toEqual([
        `${header}\n${rows[0]}`, // 58 chars; + the next row would exceed 60
        `${rows[1]}\n${rows[2]}`,
      ]);
      expect(chunks[1]?.tableHeader).toBe(header);
      expectInvariants(table, chunks, 60);
    });

    it("joins short text after the table to the last table chunk (minChars)", () => {
      const text = `${table}\nShort note.`;

      const off = chunkMarkdown(text, { targetChars: 500, overlapChars: 0, tableRows: 1 });
      expect(off.at(-1)?.content).toBe("Short note.");

      const on = chunkMarkdown(text, { targetChars: 500, overlapChars: 0, tableRows: 1, minChars: 20 });
      expect(on.at(-1)?.content).toBe(`${rows[2]}\nShort note.`);
      expect(on.at(-1)?.tableHeader).toBe(header);
      expectFullCoverage(text, on);
    });

    it("is off by default and ignores pipe lines inside fenced code", () => {
      const text = `# T\n${table}\n\`\`\`\n| not | table |\n|---|---|\n| x | y |\n\`\`\`\n`;
      const off = chunkMarkdown(text, { targetChars: 500, overlapChars: 0 });
      expect(chunkMarkdown(text, { targetChars: 500, overlapChars: 0, tableRows: 0 })).toEqual(off);
      expect(off.some((c) => c.tableHeader !== undefined)).toBe(false);

      const on = chunkMarkdown(text, { targetChars: 500, overlapChars: 0, tableRows: 1 });
      expect(on.filter((c) => c.tableHeader !== undefined).map((c) => c.content)).toEqual([
        rows[1],
        rows[2],
      ]);
      expect(on.at(-1)?.content).toContain("| not | table |");
      expect(on.at(-1)?.tableHeader).toBeUndefined();
    });

    it("keeps invariants on a mixed document", () => {
      const long = `| ${"w".repeat(90)} | x |`;
      const text = [
        "# Title",
        Array.from({ length: 6 }, (_, i) => sentence(i)).join(" "),
        "",
        header,
        ...rows,
        long,
        "",
        "## Next",
        table,
        "tail.",
        "",
        "| a |",
        "|---|",
      ].join("\n");

      for (const [targetChars, overlapChars, minChars, tableRows] of [
        [40, 0, 0, 1],
        [80, 20, 30, 2],
        [200, 50, 100, 5],
      ] as const) {
        const chunks = chunkMarkdown(text, { targetChars, overlapChars, minChars, tableRows });
        expectInvariants(text, chunks, targetChars);
        expectFullCoverage(text, chunks);
      }
    });
  });

  it("rejects invalid options", () => {
    expect(() =>
      chunkMarkdown("x", { targetChars: 10, overlapChars: 0, tableRows: -1 }),
    ).toThrow(RangeError);
    expect(() =>
      chunkMarkdown("x", { targetChars: 10, overlapChars: 0, tableRows: 0.5 }),
    ).toThrow(RangeError);
    expect(() =>
      chunkMarkdown("x", { targetChars: 10, overlapChars: 0, minChars: -1 }),
    ).toThrow(RangeError);
    expect(() =>
      chunkMarkdown("x", { targetChars: 10, overlapChars: 0, minChars: 1.5 }),
    ).toThrow(RangeError);
    expect(() =>
      chunkMarkdown("x", { targetChars: 10, overlapChars: 0, minChars: 11 }),
    ).toThrow(RangeError);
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
