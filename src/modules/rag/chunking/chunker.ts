// Markdown-aware character chunker (P7.3). Pure (no I/O): used by the retrieval eval
// (`scripts/rag-eval.ts`) and later by queue ingestion (P7.4).
//
// Algorithm:
//   1. Sections: split at ATX headings (`# ...` .. `###### ...`), ignoring headings inside
//      fenced code blocks. Sections are hard boundaries: a chunk never spans two sections.
//      A heading with no body (directly followed by another heading) is joined to the next
//      section, and so is a section shorter than `minChars` — otherwise each becomes a
//      chunk with no content to match (e.g. a lone "## Summary").
//   2. Inside a section, split recursively until every piece fits `targetChars`:
//      paragraphs → lines → sentences → words → hard cut. If the first piece is the heading
//      line alone, shorter than `minChars`, and doesn't fit together with the next
//      piece, the next piece is split finer so the heading isn't left as a chunk alone.
//   3. Pack consecutive pieces greedily into chunks of at most `targetChars`; the next chunk
//      starts with up to `overlapChars` of whole trailing pieces of the previous one.
//      If the last chunk of a section is shorter than `minChars`, it starts earlier (whole
//      pieces, never past `targetChars`): the tail gets context instead of standing alone.
//      This can overlap the previous chunk even with `overlapChars` 0.
//   4. Trim whitespace; drop whitespace-only chunks.
//
// Table-aware mode (`tableRows` > 0): inside a section, a GFM table (a run of lines starting
// with `|` whose second line is a delimiter row) is chunked apart from the text around it:
// at most `tableRows` body rows per chunk, no overlap, no `minChars` handling of rows. The
// first chunk contains the header (and headings directly above the table); every later one
// carries the header in `tableHeader`, since its content alone has no column names. Text
// after the table that is shorter than `minChars` joins the last table chunk if it fits.
// Why: one row is one fact (e.g. a failure mode → behaviour); in a chunk of 5–10 unrelated
// rows its meaning is diluted (`docs/progress/rag.md` → Retrieval eval, miss analysis).
//
// Every chunk keeps its character offsets: `content === text.slice(start, end)`. The eval
// labels relevance by offsets of an evidence quote, so labels survive chunking changes.
//
// LAB: simplified — sizes are characters, not tokens of the embedding model (no nomic
// tokenizer in Node); production would budget in model tokens. A short section is only
// merged forward (the last section of a document stays as it is), and a fenced code block
// larger than `targetChars` is split mid-block. Tables: only pipe-led GFM tables are
// detected; `targetChars` bounds `content`, not `tableHeader` + content (what gets embedded
// can be longer); production would also store the header with the row as the payload text,
// otherwise the generator sees rows without column names.

export interface ChunkingOptions {
  /** Max chunk length in characters. */
  readonly targetChars: number;
  /** Max characters repeated from the end of the previous chunk of the same section. */
  readonly overlapChars: number;
  /**
   * Sections and section tails shorter than this (trimmed characters) get merged/extended,
   * see step 1 and 3 above. Default 0 = off. Must be ≤ `targetChars`.
   */
  readonly minChars?: number;
  /** Max table body rows per chunk; default 0 = tables are chunked like other text. */
  readonly tableRows?: number;
}

/**
 * Defaults chosen by the retrieval eval (P7.3, `docs/progress/rag.md` → Retrieval eval,
 * nomic-embed-text): 800/120 beat 400/0 and 1600/200; `minChars` 100 removes heading-only
 * and tiny tail chunks at equal quality; table-aware mode (`tableRows`) was worse → off.
 * For queue ingestion (P7.4) and the eval script.
 */
export const DEFAULT_CHUNKING: Readonly<Required<Omit<ChunkingOptions, "tableRows">>> =
  Object.freeze({ targetChars: 800, overlapChars: 120, minChars: 100 });

export interface TextChunk {
  /** 0-based, sequential over the whole document. */
  readonly chunkIndex: number;
  /** Always equals `text.slice(start, end)`. */
  readonly content: string;
  readonly start: number;
  readonly end: number;
  /** Text of the nearest heading above the chunk, or null before the first heading. */
  readonly heading: string | null;
  /**
   * Table-aware mode only: header + delimiter row of the table this chunk's rows belong to,
   * set when `content` doesn't include them.
   */
  readonly tableHeader?: string;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

interface Section extends Range {
  readonly heading: string | null;
}

interface Table {
  /** Header row start .. delimiter row end (no newline). */
  readonly headerStart: number;
  readonly headerEnd: number;
  /** Body rows, each one line without its newline. */
  readonly rows: readonly Range[];
  /** Short text after the table joined to it (see header); null if none. */
  readonly tail: Range | null;
}

interface Segment extends Range {
  readonly table: Table | null;
}

interface PackedRange {
  readonly range: Range;
  readonly tableHeader?: string;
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
const TABLE_LINE = /^ {0,3}\|/;
const TABLE_DELIMITER = /^ {0,3}\|(\s*:?-+:?\s*\|)+\s*$/;
const WHITESPACE = /\s/;

export function chunkMarkdown(
  text: string,
  options: ChunkingOptions,
): TextChunk[] {
  validateOptions(options);
  const { targetChars, overlapChars } = options;
  const minChars = options.minChars ?? 0;
  const tableRows = options.tableRows ?? 0;

  const chunks: TextChunk[] = [];
  for (const section of splitSections(text, minChars)) {
    const segments: Segment[] =
      tableRows > 0 ? splitTables(text, section, minChars) : [{ ...section, table: null }];
    for (const segment of segments) {
      const packedRanges: PackedRange[] =
        segment.table === null
          ? pack(
              text,
              attachShortHead(text, splitRange(text, segment, targetChars, 0), targetChars, minChars),
              targetChars,
              overlapChars,
              minChars,
            ).map((range) => ({ range }))
          : packTable(text, segment, segment.table, targetChars, tableRows);

      for (const { range, tableHeader } of packedRanges) {
        const trimmed = trimRange(text, range);
        if (trimmed === null) {
          continue;
        }
        chunks.push({
          chunkIndex: chunks.length,
          content: text.slice(trimmed.start, trimmed.end),
          start: trimmed.start,
          end: trimmed.end,
          heading: section.heading,
          ...(tableHeader === undefined ? {} : { tableHeader }),
        });
      }
    }
  }
  return chunks;
}

function validateOptions({
  targetChars,
  overlapChars,
  minChars,
  tableRows,
}: ChunkingOptions): void {
  if (tableRows !== undefined && (!Number.isInteger(tableRows) || tableRows < 0)) {
    throw new RangeError("tableRows must be a non-negative integer");
  }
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
  if (
    minChars !== undefined &&
    (!Number.isInteger(minChars) || minChars < 0 || minChars > targetChars)
  ) {
    throw new RangeError("minChars must be an integer in [0, targetChars]");
  }
}

function splitSections(text: string, minChars: number): Section[] {
  const sections: Section[] = [];
  let sectionStart = 0;
  let heading: string | null = null;
  // Where the body of the latest heading starts (after its line); 0 before any heading.
  let bodyStart = 0;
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
        const headingOnly =
          heading !== null && text.slice(bodyStart, lineStart).trim() === "";
        const tooShort = text.slice(sectionStart, lineStart).trim().length < minChars;
        if (lineStart > sectionStart && !headingOnly && !tooShort) {
          sections.push({ start: sectionStart, end: lineStart, heading });
          sectionStart = lineStart;
        }
        // Otherwise the open section continues into this heading's section (merge forward).
        // Drop an optional closing sequence: "## Beta ##" → "Beta".
        heading = match[1]?.replace(/[ \t]+#+$/, "") ?? null;
        bodyStart = lineEnd;
      }
    }
    lineStart = lineEnd + 1;
  }

  if (text.length > sectionStart) {
    sections.push({ start: sectionStart, end: text.length, heading });
  }
  return sections;
}

interface Line extends Range {
  readonly isTableLine: boolean;
}

/**
 * Splits a section into contiguous text and table segments. Headings (and blank lines)
 * directly above a table join the table segment, so they don't become a chunk of their own;
 * text after a table that is shorter than `minChars` becomes the table's `tail`.
 */
function splitTables(text: string, section: Section, minChars: number): Segment[] {
  const lines: Line[] = [];
  let inFence = false;
  for (let start = section.start; start < section.end; ) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 || newline > section.end ? section.end : newline;
    const line = text.slice(start, end);
    if (FENCE.test(line)) {
      inFence = !inFence;
    }
    lines.push({ start, end, isTableLine: !inFence && TABLE_LINE.test(line) });
    start = end + 1;
  }

  const startsTable = (k: number): boolean => {
    const header = lines[k];
    const delimiter = lines[k + 1];
    return (
      header !== undefined &&
      delimiter !== undefined &&
      header.isTableLine &&
      delimiter.isTableLine &&
      TABLE_DELIMITER.test(text.slice(delimiter.start, delimiter.end))
    );
  };

  const segments: Segment[] = [];
  let cursor = section.start;
  let i = 0;
  while (i < lines.length) {
    const header = lines[i];
    const delimiter = lines[i + 1];
    if (header === undefined || delimiter === undefined || !startsTable(i)) {
      i += 1;
      continue;
    }
    let last = i + 1;
    while (lines[last + 1]?.isTableLine === true) {
      last += 1;
    }

    let segmentStart = header.start;
    if (header.start > cursor) {
      const before = text.slice(cursor, header.start);
      const onlyHeadings = before
        .split("\n")
        .every((l) => l.trim() === "" || HEADING.test(l));
      if (onlyHeadings) {
        segmentStart = cursor;
      } else {
        segments.push({ start: cursor, end: header.start, table: null });
      }
    }

    const rows = lines.slice(i + 2, last + 1).map(({ start, end }) => ({ start, end }));
    const tableEnd = lines[last]?.end ?? delimiter.end;
    // Short text up to the next table or section end joins this table.
    let nextTable = last + 1;
    while (nextTable < lines.length && !startsTable(nextTable)) {
      nextTable += 1;
    }
    const afterEnd = lines[nextTable]?.start ?? section.end;
    const after = { start: tableEnd, end: afterEnd };
    const afterLength = trimmedLength(text, after.start, after.end);
    const tail = afterLength > 0 && afterLength < minChars ? after : null;

    segments.push({
      start: segmentStart,
      end: tail === null ? tableEnd : tail.end,
      table: { headerStart: header.start, headerEnd: delimiter.end, rows, tail },
    });
    cursor = tail === null ? tableEnd : tail.end;
    i = tail === null ? last + 1 : nextTable;
  }
  if (cursor < section.end) {
    segments.push({ start: cursor, end: section.end, table: null });
  }
  return segments;
}

/**
 * Table chunks: the first one = everything before the first body row (headings, header) +
 * rows; later ones = rows only, with `tableHeader`. At most `tableRows` rows and
 * `targetChars` characters each; a row longer than `targetChars` is split like plain text.
 */
function packTable(
  text: string,
  segment: Segment,
  table: Table,
  targetChars: number,
  tableRows: number,
): PackedRange[] {
  const header = text.slice(table.headerStart, table.headerEnd);
  const out: PackedRange[] = [];
  let open: Range | null = { start: segment.start, end: table.headerEnd };
  let openRows = 0;
  let openHasHeader = true;
  const close = () => {
    if (open !== null) {
      out.push(openHasHeader ? { range: open } : { range: open, tableHeader: header });
    }
    open = null;
    openRows = 0;
    openHasHeader = false;
  };

  if (open.end - open.start > targetChars) {
    out.push(...splitRange(text, open, targetChars, 0).map((range) => ({ range })));
    open = null;
    openHasHeader = false;
  }
  for (const row of table.rows) {
    if (open !== null && openRows < tableRows && row.end - open.start <= targetChars) {
      open = { start: open.start, end: row.end };
      openRows += 1;
      continue;
    }
    close();
    if (row.end - row.start <= targetChars) {
      open = row;
      openRows = 1;
    } else {
      out.push(
        ...splitRange(text, row, targetChars, 0).map((range) => ({ range, tableHeader: header })),
      );
    }
  }
  if (table.tail !== null) {
    const { tail } = table;
    if (open !== null && tail.end - open.start <= targetChars) {
      open = { start: open.start, end: tail.end };
    } else {
      close();
      out.push({ range: tail });
    }
  }
  close();
  return out;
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

/**
 * A heading line shorter than `minChars` that can't share a chunk with the next piece would
 * become a chunk of its own: split that next piece finer, so its beginning fits next to the
 * heading. Only for a heading-only first piece — for body text a finer split could cut
 * mid-word, which is worse than a short chunk.
 */
function attachShortHead(
  text: string,
  pieces: Range[],
  targetChars: number,
  minChars: number,
): Range[] {
  const [head, second, ...rest] = pieces;
  const headText = head === undefined ? "" : text.slice(head.start, head.end).trim();
  if (
    head === undefined ||
    second === undefined ||
    headText.includes("\n") ||
    !HEADING.test(headText) ||
    headText.length >= minChars ||
    second.end - head.start <= targetChars
  ) {
    return pieces;
  }
  // The raw head may carry whitespace beyond its trimmed length: guard a zero budget
  // (hardCut would never advance).
  const budget = targetChars - (head.end - head.start);
  if (budget < 1) {
    return pieces;
  }
  return [head, ...splitRange(text, second, budget, 0), ...rest];
}

/**
 * Greedy packing of pieces (each ≤ targetChars) with whole-piece overlap; a last chunk
 * shorter than `minChars` is extended backwards by whole pieces (see header, step 3).
 */
function pack(
  text: string,
  pieces: readonly Range[],
  targetChars: number,
  overlapChars: number,
  minChars: number,
): Range[] {
  const chunks: Range[] = [];
  let first = 0;

  while (first < pieces.length) {
    const start = at(pieces, first).start;
    let next = first + 1;
    while (next < pieces.length && at(pieces, next).end - start <= targetChars) {
      next += 1;
    }
    const lastEnd = at(pieces, next - 1).end;
    if (next >= pieces.length) {
      // Last chunk of the section. The targetChars bound also keeps it from reaching the
      // previous chunk's start: that chunk ended because the piece after it didn't fit.
      let tailFirst = first;
      while (
        tailFirst > 0 &&
        trimmedLength(text, at(pieces, tailFirst).start, lastEnd) < minChars &&
        lastEnd - at(pieces, tailFirst - 1).start <= targetChars
      ) {
        tailFirst -= 1;
      }
      chunks.push({ start: at(pieces, tailFirst).start, end: lastEnd });
      break;
    }
    chunks.push({ start, end: lastEnd });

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

function trimmedLength(text: string, start: number, end: number): number {
  const trimmed = trimRange(text, { start, end });
  return trimmed === null ? 0 : trimmed.end - trimmed.start;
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
