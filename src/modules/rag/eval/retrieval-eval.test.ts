import { describe, expect, it } from "vitest";
import {
  chunkStats,
  cosineSimilarity,
  evaluateQuestion,
  GoldenSetSchema,
  isRelevant,
  rankChunks,
  rankingMetrics,
  resolveGoldenSet,
  sweepMinScore,
  type EvalChunk,
  type QuestionResult,
  type ResolvedQuestion,
} from "./retrieval-eval.ts";

const span = (start: number, end: number, documentId = "d") => ({
  documentId,
  start,
  end,
});

describe("GoldenSetSchema", () => {
  const question = {
    id: "q-1",
    question: "What is WAL?",
    style: "lexical",
    relevant: [{ documentId: "pg", evidence: "Write-Ahead Logging (WAL) ensures" }],
  };

  it("accepts a valid set, including negatives with no relevant documents", () => {
    const parsed = GoldenSetSchema.parse({
      version: 1,
      questions: [question, { ...question, id: "neg-1", relevant: [] }],
    });
    expect(parsed.questions).toHaveLength(2);
  });

  it("rejects duplicate ids, short evidence and unknown fields", () => {
    expect(() =>
      GoldenSetSchema.parse({ version: 1, questions: [question, question] }),
    ).toThrow(/duplicate id q-1/);
    expect(() =>
      GoldenSetSchema.parse({
        version: 1,
        questions: [{ ...question, relevant: [{ documentId: "pg", evidence: "WAL" }] }],
      }),
    ).toThrow();
    expect(() =>
      GoldenSetSchema.parse({ version: 1, questions: [{ ...question, extra: 1 }] }),
    ).toThrow();
  });
});

describe("resolveGoldenSet", () => {
  const corpus = new Map([["pg", "intro. Write-Ahead Logging (WAL) ensures durability. end"]]);
  const set = (evidence: string, documentId = "pg") =>
    GoldenSetSchema.parse({
      version: 1,
      questions: [
        { id: "q", question: "?", style: "lexical", relevant: [{ documentId, evidence }] },
      ],
    });

  it("returns the evidence offsets", () => {
    const [resolved] = resolveGoldenSet(set("Write-Ahead Logging (WAL) ensures"), corpus);
    expect(resolved?.evidence).toEqual([span(7, 40, "pg")]);
  });

  it("fails fast on a missing, ambiguous or unknown-document quote", () => {
    expect(() => resolveGoldenSet(set("Write-Ahead Logging is not here"), corpus)).toThrow(
      /not found verbatim/,
    );
    const twice = new Map([["pg", "same quote here long enough. same quote here long enough."]]);
    expect(() => resolveGoldenSet(set("same quote here long enough"), twice)).toThrow(
      /more than once/,
    );
    expect(() =>
      resolveGoldenSet(set("Write-Ahead Logging (WAL) ensures", "nope"), corpus),
    ).toThrow(/unknown documentId/);
  });
});

describe("isRelevant", () => {
  it("needs half of the evidence (or half of a shorter chunk) inside the overlap", () => {
    const evidence = span(100, 200);
    expect(isRelevant(span(0, 150), evidence)).toBe(true); // 50 of 100
    expect(isRelevant(span(0, 149), evidence)).toBe(false); // 49 of 100
    expect(isRelevant(span(190, 230), evidence)).toBe(false); // 10 of 40-char chunk
    expect(isRelevant(span(180, 220), evidence)).toBe(true); // 20 of 40-char chunk
    expect(isRelevant(span(200, 300), evidence)).toBe(false); // touches only
    expect(isRelevant(span(100, 200, "other"), evidence)).toBe(false);
  });
});

describe("cosineSimilarity / rankChunks", () => {
  it("computes cosine and rejects mismatched or zero vectors", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 1], [2, 2])).toBeCloseTo(1);
    expect(() => cosineSimilarity([1], [1, 0])).toThrow(/dimension/);
    expect(() => cosineSimilarity([0, 0], [1, 0])).toThrow(/zero/);
  });

  it("ranks by score, ties by chunk order, limited", () => {
    const ranked = rankChunks([1, 0], [[0, 1], [1, 0], [2, 0], [1, 1]], 3);
    expect(ranked.map((r) => r.chunkIndex)).toEqual([1, 2, 3]);
  });
});

const chunks: EvalChunk[] = [
  { ...span(0, 100), content: "a" },
  { ...span(100, 200), content: "b" },
  { ...span(200, 300), content: "c" },
];

function question(evidence: ReturnType<typeof span>[], id = "q"): ResolvedQuestion {
  return { id, question: "?", style: "paraphrase", evidence };
}

describe("evaluateQuestion / rankingMetrics", () => {
  const ks = [1, 3];

  it("finds the first relevant rank and per-k span coverage", () => {
    const result = evaluateQuestion(
      question([span(120, 180), span(220, 280)]),
      [
        { chunkIndex: 0, score: 0.9 },
        { chunkIndex: 2, score: 0.8 },
        { chunkIndex: 1, score: 0.7 },
      ],
      chunks,
      ks,
    );
    expect(result.firstRelevantRank).toBe(2);
    expect(result.coveredSpansAtK).toEqual({ 1: 0, 3: 2 });
    expect(result.ranked.map((r) => r.relevant)).toEqual([false, true, true]);
  });

  it("aggregates hit@k, recall@k and MRR over answerable questions only", () => {
    const ranked = [
      { chunkIndex: 1, score: 0.9 },
      { chunkIndex: 0, score: 0.5 },
    ];
    const results = [
      evaluateQuestion(question([span(100, 200)], "a"), ranked, chunks, ks), // rank 1
      evaluateQuestion(question([span(0, 100), span(200, 300)], "b"), ranked, chunks, ks), // rank 2, 1/2 spans
      evaluateQuestion(question([], "neg"), ranked, chunks, ks), // negative: ignored
    ];
    const metrics = rankingMetrics(results, ks);

    expect(metrics.questions).toBe(2);
    expect(metrics.hitAtK).toEqual({ 1: 0.5, 3: 1 });
    expect(metrics.recallAtK).toEqual({ 1: 0.5, 3: 0.75 });
    expect(metrics.mrr).toBeCloseTo(0.75);
  });
});

describe("sweepMinScore", () => {
  const result = (
    answerable: boolean,
    ranked: { score: number; relevant: boolean }[],
  ): QuestionResult => ({
    id: "x",
    style: "lexical",
    answerable,
    ranked: ranked.map((r, chunkIndex) => ({ ...r, chunkIndex })),
    firstRelevantRank: null,
    coveredSpansAtK: {},
    evidenceCount: answerable ? 1 : 0,
  });

  it("counts empty contexts, hits and negatives with context per threshold", () => {
    const results = [
      result(true, [{ score: 0.8, relevant: true }]),
      result(true, [
        { score: 0.6, relevant: false },
        { score: 0.55, relevant: true },
      ]),
      result(false, [{ score: 0.5, relevant: false }]),
    ];
    const sweep = sweepMinScore(results, [0, 0.58, 0.9], 5);

    expect(sweep).toEqual({
      contextK: 5,
      answerable: 2,
      negatives: 1,
      rows: [
        { minScore: 0, answerableEmpty: 0, answerableHit: 2, negativeWithContext: 1 },
        { minScore: 0.58, answerableEmpty: 0, answerableHit: 1, negativeWithContext: 0 },
        { minScore: 0.9, answerableEmpty: 2, answerableHit: 0, negativeWithContext: 0 },
      ],
    });
  });

  it("only looks at the top contextK results", () => {
    const sweep = sweepMinScore(
      [
        result(true, [
          { score: 0.9, relevant: false },
          { score: 0.8, relevant: true },
        ]),
      ],
      [0],
      1,
    );
    expect(sweep.rows[0]?.answerableHit).toBe(0);
  });
});

describe("chunkStats", () => {
  it("returns length statistics", () => {
    expect(chunkStats([{ content: "aaaa" }, { content: "a" }, { content: "aa" }, { content: "aaa" }])).toEqual({
      count: 4,
      minChars: 1,
      medianChars: 2.5,
      meanChars: 3,
      maxChars: 4,
    });
    expect(chunkStats([]).count).toBe(0);
  });
});
