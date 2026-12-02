// Retrieval evaluation (P7.3): pure scoring over a golden set. No I/O — the script
// `scripts/rag-eval.ts` loads files, embeds (Ollama, on-disk cache) and writes reports.
//
// Relevance is defined by character offsets, not chunk ids: each golden question names
// evidence quotes (verbatim substrings of a corpus document); a chunk is relevant when it
// overlaps a quote enough. Labels therefore survive changes of chunk size and overlap.
//
// Retrieval is exact (brute-force cosine in memory), like Qdrant on a small collection.
// LAB: simplified — production evals would also run against the real vector store (HNSW
// approximation, payload filters) and track answer quality (faithfulness → P8).

import { z } from "zod";

export const GoldenQuestionSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    question: z.string().trim().min(1).max(1000),
    /** lexical: reuses the document's wording; paraphrase: different words, same meaning. */
    style: z.enum(["lexical", "paraphrase"]),
    /** Empty = unanswerable from the corpus (negative). */
    relevant: z.array(
      z
        .object({
          documentId: z.string().min(1),
          evidence: z.string().min(20),
        })
        .strict(),
    ),
  })
  .strict();

export const GoldenSetSchema = z
  .object({
    version: z.literal(1),
    questions: z.array(GoldenQuestionSchema).min(1),
  })
  .strict()
  .superRefine((set, ctx) => {
    const seen = new Set<string>();
    set.questions.forEach((q, index) => {
      if (seen.has(q.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["questions", index, "id"],
          message: `duplicate id ${q.id}`,
        });
      }
      seen.add(q.id);
    });
  });

export type GoldenQuestion = z.infer<typeof GoldenQuestionSchema>;
export type GoldenSet = z.infer<typeof GoldenSetSchema>;

export interface Span {
  readonly documentId: string;
  readonly start: number;
  readonly end: number;
}

export interface ResolvedQuestion {
  readonly id: string;
  readonly question: string;
  readonly style: GoldenQuestion["style"];
  /** Empty for negatives. */
  readonly evidence: readonly Span[];
}

export interface EvalChunk extends Span {
  readonly content: string;
}

/**
 * Locates each evidence quote in its document. Fail-fast: a quote that is missing or occurs
 * more than once is a broken label (corpus edited, quote too short), never silently skipped.
 */
export function resolveGoldenSet(
  set: GoldenSet,
  corpus: ReadonlyMap<string, string>,
): ResolvedQuestion[] {
  return set.questions.map((q) => ({
    id: q.id,
    question: q.question,
    style: q.style,
    evidence: q.relevant.map(({ documentId, evidence }) => {
      const text = corpus.get(documentId);
      if (text === undefined) {
        throw new Error(`${q.id}: unknown documentId "${documentId}"`);
      }
      const start = text.indexOf(evidence);
      if (start === -1) {
        throw new Error(`${q.id}: evidence not found verbatim in ${documentId}`);
      }
      if (text.indexOf(evidence, start + 1) !== -1) {
        throw new Error(
          `${q.id}: evidence occurs more than once in ${documentId}; quote a longer passage`,
        );
      }
      return { documentId, start, end: start + evidence.length };
    }),
  }));
}

/**
 * A chunk is relevant when it covers at least half of the evidence span — or, for a chunk
 * shorter than the span, when at least half of the chunk lies inside it. One shared
 * character (e.g. an overlap edge) does not count.
 */
export function isRelevant(chunk: Span, span: Span): boolean {
  if (chunk.documentId !== span.documentId) {
    return false;
  }
  const overlap = Math.min(chunk.end, span.end) - Math.max(chunk.start, span.start);
  if (overlap <= 0) {
    return false;
  }
  const needed = Math.min(span.end - span.start, chunk.end - chunk.start) / 2;
  return overlap >= needed;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error(`cosine: dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    throw new Error("cosine: zero vector");
  }
  return dot / Math.sqrt(normA * normB);
}

export interface ScoredChunk {
  readonly chunkIndex: number;
  readonly score: number;
}

/** Top `limit` chunks by cosine, ties broken by chunk order (deterministic). */
export function rankChunks(
  query: readonly number[],
  chunkVectors: readonly (readonly number[])[],
  limit: number,
): ScoredChunk[] {
  return chunkVectors
    .map((vector, chunkIndex) => ({
      chunkIndex,
      score: cosineSimilarity(query, vector),
    }))
    .sort((x, y) => y.score - x.score || x.chunkIndex - y.chunkIndex)
    .slice(0, limit);
}

export interface QuestionResult {
  readonly id: string;
  readonly style: GoldenQuestion["style"];
  readonly answerable: boolean;
  /** Ranked results (score + whether the chunk is relevant). */
  readonly ranked: readonly { chunkIndex: number; score: number; relevant: boolean }[];
  /** 1-based rank of the first relevant chunk in `ranked`, or null. */
  readonly firstRelevantRank: number | null;
  /** Evidence spans covered by the top k, per k in `ks`. */
  readonly coveredSpansAtK: Readonly<Record<number, number>>;
  readonly evidenceCount: number;
}

export function evaluateQuestion(
  question: ResolvedQuestion,
  ranked: readonly ScoredChunk[],
  chunks: readonly EvalChunk[],
  ks: readonly number[],
): QuestionResult {
  const chunkAt = (index: number): EvalChunk => {
    const chunk = chunks[index];
    if (chunk === undefined) {
      throw new Error(`chunk ${index} out of range`);
    }
    return chunk;
  };

  const rankedWithRelevance = ranked.map((r) => ({
    chunkIndex: r.chunkIndex,
    score: r.score,
    relevant: question.evidence.some((span) => isRelevant(chunkAt(r.chunkIndex), span)),
  }));
  const firstIndex = rankedWithRelevance.findIndex((r) => r.relevant);

  const coveredSpansAtK: Record<number, number> = {};
  for (const k of ks) {
    const top = ranked.slice(0, k).map((r) => chunkAt(r.chunkIndex));
    coveredSpansAtK[k] = question.evidence.filter((span) =>
      top.some((chunk) => isRelevant(chunk, span)),
    ).length;
  }

  return {
    id: question.id,
    style: question.style,
    answerable: question.evidence.length > 0,
    ranked: rankedWithRelevance,
    firstRelevantRank: firstIndex === -1 ? null : firstIndex + 1,
    coveredSpansAtK,
    evidenceCount: question.evidence.length,
  };
}

export interface RankingMetrics {
  readonly questions: number;
  /** Share of questions with ≥1 relevant chunk in the top k. */
  readonly hitAtK: Readonly<Record<number, number>>;
  /** Mean share of evidence spans covered by the top k. */
  readonly recallAtK: Readonly<Record<number, number>>;
  /** Mean reciprocal rank of the first relevant chunk (0 when none in the ranked list). */
  readonly mrr: number;
}

/** Over answerable questions only (negatives have nothing to rank). */
export function rankingMetrics(
  results: readonly QuestionResult[],
  ks: readonly number[],
): RankingMetrics {
  const answerable = results.filter((r) => r.answerable);
  const n = answerable.length;
  const mean = (values: number[]): number =>
    n === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / n;

  const hitAtK: Record<number, number> = {};
  const recallAtK: Record<number, number> = {};
  for (const k of ks) {
    hitAtK[k] = mean(
      answerable.map((r) =>
        r.firstRelevantRank !== null && r.firstRelevantRank <= k ? 1 : 0,
      ),
    );
    recallAtK[k] = mean(
      answerable.map((r) => (r.coveredSpansAtK[k] ?? 0) / r.evidenceCount),
    );
  }

  return {
    questions: n,
    hitAtK,
    recallAtK,
    mrr: mean(
      answerable.map((r) =>
        r.firstRelevantRank === null ? 0 : 1 / r.firstRelevantRank,
      ),
    ),
  };
}

export interface ThresholdRow {
  readonly minScore: number;
  /** Answerable questions whose context (top contextK with score ≥ minScore) is empty. */
  readonly answerableEmpty: number;
  /** Answerable questions whose context contains a relevant chunk. */
  readonly answerableHit: number;
  /** Negatives that still get a non-empty context (→ a generation call on irrelevant text). */
  readonly negativeWithContext: number;
}

export interface ThresholdSweep {
  readonly contextK: number;
  readonly answerable: number;
  readonly negatives: number;
  readonly rows: readonly ThresholdRow[];
}

/**
 * Mirrors ContextBuilderService: context = top `contextK` results with score ≥ minScore.
 * Counts, not rates: the golden set is small, absolute numbers keep noise visible.
 */
export function sweepMinScore(
  results: readonly QuestionResult[],
  thresholds: readonly number[],
  contextK: number,
): ThresholdSweep {
  const answerable = results.filter((r) => r.answerable);
  const negatives = results.filter((r) => !r.answerable);
  const context = (r: QuestionResult, minScore: number) =>
    r.ranked.slice(0, contextK).filter((c) => c.score >= minScore);

  return {
    contextK,
    answerable: answerable.length,
    negatives: negatives.length,
    rows: thresholds.map((minScore) => ({
      minScore,
      answerableEmpty: answerable.filter((r) => context(r, minScore).length === 0).length,
      answerableHit: answerable.filter((r) => context(r, minScore).some((c) => c.relevant))
        .length,
      negativeWithContext: negatives.filter((r) => context(r, minScore).length > 0).length,
    })),
  };
}

export interface ChunkStats {
  readonly count: number;
  readonly minChars: number;
  readonly medianChars: number;
  readonly meanChars: number;
  readonly maxChars: number;
}

export function chunkStats(chunks: readonly { content: string }[]): ChunkStats {
  const lengths = chunks.map((c) => c.content.length).sort((a, b) => a - b);
  const count = lengths.length;
  if (count === 0) {
    return { count: 0, minChars: 0, medianChars: 0, meanChars: 0, maxChars: 0 };
  }
  const mid = Math.floor(count / 2);
  const median =
    count % 2 === 1
      ? (lengths[mid] ?? 0)
      : ((lengths[mid - 1] ?? 0) + (lengths[mid] ?? 0)) / 2;
  return {
    count,
    minChars: lengths[0] ?? 0,
    medianChars: median,
    meanChars: Math.round(lengths.reduce((s, v) => s + v, 0) / count),
    maxChars: lengths[count - 1] ?? 0,
  };
}
