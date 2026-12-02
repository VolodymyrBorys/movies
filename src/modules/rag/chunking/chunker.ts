// Markdown-aware character chunker (P7.3). Pure (no I/O): used by the retrieval eval
// (`scripts/rag-eval.ts`) and later by queue ingestion (P7.4).
//
// Algorithm:
//   1. Sections: split at ATX headings (`# ...` .. `###### ...`), ignoring headings inside
//      fenced code blocks. Sections are hard boundaries: a chunk never spans two headings.
//   2. Inside a section, split recursively until every piece fits `targetChars`:
//      paragraphs → lines → sentences → words → hard cut.
//   3. Pack consecutive pieces greedily into chunks of at most `targetChars`; the next chunk
//      starts with up to `overlapChars` of whole trailing pieces of the previous one.
//   4. Trim whitespace; drop whitespace-only chunks.
//
// Every chunk keeps its character offsets: `content === text.slice(start, end)`. The eval
// labels relevance by offsets of an evidence quote, so labels survive chunking changes.
//
// LAB: simplified — sizes are characters, not tokens of the embedding model (no nomic
// tokenizer in Node); production would budget in model tokens. Small sections are not merged
// with neighbours, and a fenced code block larger than `targetChars` is split mid-block.

export interface ChunkingOptions {
  /** Max chunk length in characters. */
  readonly targetChars: number;
  /** Max characters repeated from the end of the previous chunk of the same section. */
  readonly overlapChars: number;
}

export interface TextChunk {
  /** 0-based, sequential over the whole document. */
  readonly chunkIndex: number;
  /** Always equals `text.slice(start, end)`. */
  readonly content: string;
  readonly start: number;
  readonly end: number;
  /** Text of the nearest heading above the chunk, or null before the first heading. */
  readonly heading: string | null;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

interface Section extends Range {
  readonly heading: string | null;
}

// Split points are placed after each match: the separator stays with the preceding piece.
const SEPARATORS: readonly RegExp[] = [
  /\n[ \t]*\n\s*/g, // paragraph (blank line)
  /\n/g, // line
  /(?<=[.!?])\s+/g, // sentence
  /\s+/g, // word
];

const FENCE = /^ {0,3}(```|~~~)/;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*\S)/;
const WHITESPACE = /\s/;

export function chunkMarkdown(
  text: string,
  options: ChunkingOptions,
): TextChunk[] {
  validateOptions(options);

  const chunks: TextChunk[] = [];
  for (const section of splitSections(text)) {
    const pieces = splitRange(text, section, options.targetChars, 0);
    for (const packed of pack(pieces, options)) {
      const trimmed = trimRange(text, packed);
      if (trimmed === null) {
        continue;
      }
      chunks.push({
        chunkIndex: chunks.length,
        content: text.slice(trimmed.start, trimmed.end),
        start: trimmed.start,
        end: trimmed.end,
        heading: section.heading,
      });
    }
  }
  return chunks;
}

function validateOptions({ targetChars, overlapChars }: ChunkingOptions): void {
  if (!Number.isInteger(targetChars) || targetChars < 1) {
    throw new RangeError("targetChars must be a positive integer");
  }
  if (
    !Number.isInteger(overlapChars) ||
    overlapChars < 0 ||
    overlapChars >= targetChars
  ) {
    throw new RangeError(
      "overlapChars must be an integer in [0, targetChars)",
    );
  }
}

function splitSections(text: string): Section[] {
  const sections: Section[] = [];
  let sectionStart = 0;
  let heading: string | null = null;
  let inFence = false;
  let lineStart = 0;

  while (lineStart < text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd);

    if (FENCE.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      const match = HEADING.exec(line);
      if (match !== null) {
        if (lineStart > sectionStart) {
          sections.push({ start: sectionStart, end: lineStart, heading });
        }
        sectionStart = lineStart;
        // Drop an optional closing sequence: "## Beta ##" → "Beta".
        heading = match[1]?.replace(/[ \t]+#+$/, "") ?? null;
      }
    }
    lineStart = lineEnd + 1;
  }

  if (text.length > sectionStart) {
    sections.push({ start: sectionStart, end: text.length, heading });
  }
  return sections;
}

/** Contiguous pieces covering `range`, each at most `target` characters long. */
function splitRange(
  text: string,
  range: Range,
  target: number,
  level: number,
): Range[] {
  if (range.end - range.start <= target) {
    return [range];
  }
  const separator = SEPARATORS[level];
  if (separator === undefined) {
    return hardCut(range, target);
  }

  const points: number[] = [];
  for (const match of text.slice(range.start, range.end).matchAll(separator)) {
    const point = range.start + match.index + match[0].length;
    if (point > range.start && point < range.end) {
      points.push(point);
    }
  }
  if (points.length === 0) {
    return splitRange(text, range, target, level + 1);
  }

  const pieces: Range[] = [];
  let start = range.start;
  for (const point of [...points, range.end]) {
    if (point > start) {
      pieces.push({ start, end: point });
      start = point;
    }
  }
  return pieces.flatMap((piece) => splitRange(text, piece, target, level + 1));
}

function hardCut(range: Range, target: number): Range[] {
  const pieces: Range[] = [];
  for (let start = range.start; start < range.end; start += target) {
    pieces.push({ start, end: Math.min(start + target, range.end) });
  }
  return pieces;
}

/** Greedy packing of pieces (each ≤ targetChars) with whole-piece overlap. */
function pack(pieces: readonly Range[], options: ChunkingOptions): Range[] {
  const { targetChars, overlapChars } = options;
  const chunks: Range[] = [];
  let first = 0;

  while (first < pieces.length) {
    const start = at(pieces, first).start;
    let next = first + 1;
    while (next < pieces.length && at(pieces, next).end - start <= targetChars) {
      next += 1;
    }
    const lastEnd = at(pieces, next - 1).end;
    chunks.push({ start, end: lastEnd });
    if (next >= pieces.length) {
      break;
    }

    // Step back over whole trailing pieces while they fit the overlap budget and the next
    // piece still fits after them. The next chunk always starts after `first` (progress).
    let overlapStart = next;
    while (
      overlapStart - 1 > first &&
      lastEnd - at(pieces, overlapStart - 1).start <= overlapChars &&
      at(pieces, next).end - at(pieces, overlapStart - 1).start <= targetChars
    ) {
      overlapStart -= 1;
    }
    first = overlapStart;
  }
  return chunks;
}

function at(pieces: readonly Range[], index: number): Range {
  const piece = pieces[index];
  if (piece === undefined) {
    throw new Error(`chunker: piece ${index} out of range`);
  }
  return piece;
}

function trimRange(text: string, range: Range): Range | null {
  let start = range.start;
  let end = range.end;
  while (start < end && WHITESPACE.test(text.charAt(start))) {
    start += 1;
  }
  while (end > start && WHITESPACE.test(text.charAt(end - 1))) {
    end -= 1;
  }
  return start < end ? { start, end } : null;
}
