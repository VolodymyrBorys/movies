// Retrieval eval (P7.3): golden set → chunk corpus → embed (Ollama, on-disk cache) →
// exact cosine top-k → recall@k / MRR / minScore sweep → report in docs/eval/runs/.
//
// Run (owner; needs local Ollama with nomic-embed-text, no Qdrant/PG/Redis/Gemini):
//   node --env-file-if-exists=.env scripts/rag-eval.ts --target 800 --overlap 120
//   node scripts/rag-eval.ts --check            # labels + chunk stats only, no embeddings
// Options:
//   --target <chars>    max chunk length (default: DEFAULT_CHUNKING, 800)
//   --overlap <chars>   overlap between chunks of one section (default: DEFAULT_CHUNKING, 120)
//   --min-chars <chars> merge sections / extend section tails shorter than this
//                       (default: DEFAULT_CHUNKING, 100; 0 = off)
//   --table-rows <n>    table-aware chunking: max table rows per chunk (default 0 = off); a
//                       table chunk is embedded as "<heading>\n\n<table header>\n<rows>"
//   --heading-prefix    embed "<section heading>\n\n<chunk>" instead of the chunk alone
//   --label <text>      report name suffix (default t<target>-o<overlap>[-m<min>][-r<rows>][-h])
//   --check             validate the golden set against the chunked corpus and exit
//
// Side effects: reads eval/, writes .cache/rag-eval/ (gitignored) and docs/eval/runs/.
// Calls only Ollama (OLLAMA_URL, default http://127.0.0.1:11434) — never Gemini, never Qdrant.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { ragConfig } from "../src/config/rag.ts";
import { chunkMarkdown, DEFAULT_CHUNKING } from "../src/modules/rag/chunking/chunker.ts";
import { EmbeddingService } from "../src/modules/rag/embedding/embedding.service.ts";
import { OllamaEmbeddingProvider } from "../src/modules/rag/embedding/ollama-embedding.provider.ts";
import {
  chunkStats,
  evaluateQuestion,
  GoldenSetSchema,
  isRelevant,
  rankChunks,
  rankingMetrics,
  resolveGoldenSet,
  sweepMinScore,
  type EvalChunk,
  type QuestionResult,
} from "../src/modules/rag/eval/retrieval-eval.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const CORPUS_DIR = path.join(ROOT, "eval/corpus");
const GOLDEN_SET = path.join(ROOT, "eval/golden-set.json");
const CACHE_DIR = path.join(ROOT, ".cache/rag-eval");
const REPORT_DIR = path.join(ROOT, "docs/eval/runs");

const KS = [1, 3, 5, 10] as const;
const RANK_LIMIT = 10;
// Mirrors the API defaults: Qdrant search limit 5, ContextBuilder maxChunks 5.
const CONTEXT_K = 5;
const THRESHOLDS = Array.from({ length: 19 }, (_, i) => Math.round(i * 5) / 100); // 0..0.9
// Cold model load in Ollama can take seconds; the API keeps its own 10 s timeout.
const EVAL_EMBED_TIMEOUT_MS = 60_000;

interface Args {
  target: number;
  overlap: number;
  minChars: number;
  tableRows: number;
  headingPrefix: boolean;
  label: string;
  check: boolean;
}

function parseCli(): Args {
  const { values } = parseArgs({
    options: {
      target: { type: "string", default: String(DEFAULT_CHUNKING.targetChars) },
      overlap: { type: "string", default: String(DEFAULT_CHUNKING.overlapChars) },
      "min-chars": { type: "string", default: String(DEFAULT_CHUNKING.minChars) },
      "table-rows": { type: "string", default: "0" },
      "heading-prefix": { type: "boolean", default: false },
      label: { type: "string" },
      check: { type: "boolean", default: false },
    },
    strict: true,
  });
  const target = Number(values.target);
  const overlap = Number(values.overlap);
  const minChars = Number(values["min-chars"]);
  const tableRows = Number(values["table-rows"]);
  const headingPrefix = values["heading-prefix"];
  const label =
    values.label ??
    `t${target}-o${overlap}${minChars > 0 ? `-m${minChars}` : ""}${tableRows > 0 ? `-r${tableRows}` : ""}${headingPrefix ? "-h" : ""}`;
  if (!/^[a-z0-9-]+$/i.test(label)) {
    throw new Error("--label: letters, digits and '-' only");
  }
  return { target, overlap, minChars, tableRows, headingPrefix, label, check: values.check };
}

const sha256 = (data: string): string =>
  createHash("sha256").update(data).digest("hex");

async function loadCorpus(): Promise<Map<string, string>> {
  const files = (await readdir(CORPUS_DIR)).filter((f) => f.endsWith(".md")).sort();
  const corpus = new Map<string, string>();
  for (const file of files) {
    corpus.set(file.slice(0, -".md".length), await readFile(path.join(CORPUS_DIR, file), "utf8"));
  }
  if (corpus.size === 0) {
    throw new Error(`no .md files in ${CORPUS_DIR}`);
  }
  return corpus;
}

function corpusHash(corpus: ReadonlyMap<string, string>): string {
  return sha256([...corpus].map(([id, text]) => `${id}\0${text}`).join("\0\0"));
}

interface ChunkWithText extends EvalChunk {
  readonly chunkIndex: number;
  /** What gets embedded (chunk, optionally prefixed by its heading). */
  readonly embedText: string;
}

function chunkCorpus(corpus: ReadonlyMap<string, string>, args: Args): ChunkWithText[] {
  const all: ChunkWithText[] = [];
  for (const [documentId, text] of corpus) {
    for (const chunk of chunkMarkdown(text, {
      targetChars: args.target,
      overlapChars: args.overlap,
      minChars: args.minChars,
      tableRows: args.tableRows,
    })) {
      const prefixed =
        (args.headingPrefix || chunk.tableHeader !== undefined) &&
        chunk.heading !== null &&
        !chunk.content.startsWith("#");
      const body =
        chunk.tableHeader === undefined ? chunk.content : `${chunk.tableHeader}\n${chunk.content}`;
      all.push({
        documentId,
        chunkIndex: chunk.chunkIndex,
        start: chunk.start,
        end: chunk.end,
        content: chunk.content,
        embedText: prefixed ? `${chunk.heading}\n\n${body}` : body,
      });
    }
  }
  return all;
}

/** Embeddings cached per (model, task type, exact text): re-runs only embed what changed. */
class CachedEmbedder {
  hits = 0;
  misses = 0;
  private readonly service: EmbeddingService;

  constructor(url: string) {
    this.service = new EmbeddingService({
      provider: new OllamaEmbeddingProvider({ url, timeoutMs: EVAL_EMBED_TIMEOUT_MS }),
    });
  }

  get profile() {
    return this.service.profile;
  }

  async embed(text: string, kind: "query" | "document"): Promise<number[]> {
    const { model, dimensions } = this.profile;
    const file = path.join(CACHE_DIR, model, `${sha256(JSON.stringify([model, kind, text]))}.json`);
    try {
      const cached: unknown = JSON.parse(await readFile(file, "utf8"));
      if (
        Array.isArray(cached) &&
        cached.length === dimensions &&
        cached.every((v) => typeof v === "number" && Number.isFinite(v))
      ) {
        this.hits += 1;
        return cached as number[];
      }
      console.warn(`cache: invalid entry ${path.basename(file)}, re-embedding`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }

    this.misses += 1;
    const vector =
      kind === "query"
        ? await this.service.embedQuery(text)
        : await this.service.embedDocument(text);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(vector));
    return vector;
  }
}

function gitRevision(): { sha: string; dirty: boolean } {
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  return {
    sha: run(["rev-parse", "--short", "HEAD"]),
    dirty: run(["status", "--porcelain", "--", "eval", "src/modules/rag", "scripts/rag-eval.ts"]) !== "",
  };
}

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;

function markdownReport(report: Report): string {
  const lines: string[] = [];
  const { ranking, sweep } = report;
  lines.push(
    `# Retrieval eval ${report.label} — ${report.createdAt}`,
    "",
    `Model \`${report.embedding.model}\` (${report.embedding.dimensions} dims) · chunking target ${report.chunking.targetChars} / overlap ${report.chunking.overlapChars}${report.chunking.minChars > 0 ? ` / min ${report.chunking.minChars}` : ""}${report.chunking.tableRows > 0 ? ` / table rows ${report.chunking.tableRows}` : ""}${report.chunking.headingPrefix ? " / heading prefix" : ""} · git \`${report.git.sha}\`${report.git.dirty ? " (dirty)" : ""}`,
    `Corpus ${report.corpus.documents} docs, sha256 \`${report.corpus.sha256.slice(0, 12)}\` · golden set ${report.goldenSet.answerable} answerable + ${report.goldenSet.negatives} negatives, sha256 \`${report.goldenSet.sha256.slice(0, 12)}\``,
    `Chunks ${report.chunkStats.count}: min ${report.chunkStats.minChars} / median ${report.chunkStats.medianChars} / mean ${report.chunkStats.meanChars} / max ${report.chunkStats.maxChars} chars`,
    "",
    "## Ranking (answerable questions)",
    "",
    `| Subset | n | ${KS.map((k) => `hit@${k}`).join(" | ")} | ${KS.map((k) => `recall@${k}`).join(" | ")} | MRR@${RANK_LIMIT} |`,
    `| --- | --- | ${KS.map(() => "---").join(" | ")} | ${KS.map(() => "---").join(" | ")} | --- |`,
  );
  for (const [name, m] of Object.entries(ranking)) {
    lines.push(
      `| ${name} | ${m.questions} | ${KS.map((k) => pct(m.hitAtK[k] ?? 0)).join(" | ")} | ${KS.map((k) => pct(m.recallAtK[k] ?? 0)).join(" | ")} | ${m.mrr.toFixed(3)} |`,
    );
  }
  lines.push(
    "",
    `## minScore sweep (context = top ${sweep.contextK} with score ≥ minScore)`,
    "",
    `| minScore | answerable: empty context (of ${sweep.answerable}) | answerable: relevant in context | negatives with context (of ${sweep.negatives}) |`,
    "| --- | --- | --- | --- |",
    ...sweep.rows.map(
      (r) =>
        `| ${r.minScore.toFixed(2)} | ${r.answerableEmpty} | ${r.answerableHit} | ${r.negativeWithContext} |`,
    ),
    "",
    "## Score distribution",
    "",
    `Top-1 score, answerable: ${report.scores.answerableTop1}`,
    `Top-1 score, negatives: ${report.scores.negativeTop1}`,
    "",
    "## Misses (no relevant chunk in top 10)",
    "",
    ...(report.misses.length === 0 ? ["none"] : report.misses.map((id) => `- ${id}`)),
    "",
  );
  return lines.join("\n");
}

interface Report {
  createdAt: string;
  label: string;
  git: { sha: string; dirty: boolean };
  embedding: { provider: string; model: string; dimensions: number };
  chunking: {
    targetChars: number;
    overlapChars: number;
    minChars: number;
    tableRows: number;
    headingPrefix: boolean;
  };
  corpus: { documents: number; sha256: string };
  goldenSet: { sha256: string; answerable: number; negatives: number };
  chunkStats: ReturnType<typeof chunkStats>;
  ranking: Record<"all" | "lexical" | "paraphrase", ReturnType<typeof rankingMetrics>>;
  sweep: ReturnType<typeof sweepMinScore>;
  scores: { answerableTop1: string; negativeTop1: string };
  misses: string[];
  perQuestion: {
    id: string;
    style: string;
    answerable: boolean;
    firstRelevantRank: number | null;
    top: { documentId: string; chunkIndex: number; score: number; relevant: boolean }[];
  }[];
}

function distribution(values: number[]): string {
  if (values.length === 0) {
    return "n/a";
  }
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  return `min ${q(0).toFixed(3)} · p25 ${q(0.25).toFixed(3)} · median ${q(0.5).toFixed(3)} · p75 ${q(0.75).toFixed(3)} · max ${(sorted.at(-1) ?? 0).toFixed(3)}`;
}

async function main(): Promise<void> {
  const args = parseCli();
  const corpus = await loadCorpus();
  const goldenRaw = await readFile(GOLDEN_SET, "utf8");
  const golden = GoldenSetSchema.parse(JSON.parse(goldenRaw));
  const questions = resolveGoldenSet(golden, corpus);
  const chunks = chunkCorpus(corpus, args);
  const stats = chunkStats(chunks);

  console.log(
    `corpus: ${corpus.size} docs · chunks: ${stats.count} (median ${stats.medianChars}, max ${stats.maxChars} chars) · questions: ${questions.length} (${questions.filter((q) => q.evidence.length === 0).length} negatives)`,
  );

  // Every evidence span must be reachable by at least one chunk, otherwise recall is capped.
  for (const q of questions) {
    for (const span of q.evidence) {
      if (!chunks.some((c) => isRelevant(c, span))) {
        throw new Error(`${q.id}: no chunk is relevant to evidence in ${span.documentId}`);
      }
    }
  }
  if (args.check) {
    console.log("check: golden set valid, every evidence span reachable");
    return;
  }

  const embedder = new CachedEmbedder(ragConfig?.ollama.url ?? "http://127.0.0.1:11434");
  const chunkVectors: number[][] = [];
  for (const [i, chunk] of chunks.entries()) {
    chunkVectors.push(await embedder.embed(chunk.embedText, "document"));
    if ((i + 1) % 50 === 0) {
      console.log(`embedded ${i + 1}/${chunks.length} chunks`);
    }
  }

  const results: QuestionResult[] = [];
  for (const q of questions) {
    const vector = await embedder.embed(q.question, "query");
    results.push(evaluateQuestion(q, rankChunks(vector, chunkVectors, RANK_LIMIT), chunks, KS));
  }
  console.log(`embeddings: ${embedder.misses} computed, ${embedder.hits} from cache`);

  const top1 = (answerable: boolean) =>
    results.filter((r) => r.answerable === answerable).map((r) => r.ranked[0]?.score ?? 0);
  const createdAt = new Date().toISOString();
  const profile = embedder.profile;

  const report: Report = {
    createdAt,
    label: args.label,
    git: gitRevision(),
    embedding: { provider: profile.provider, model: profile.model, dimensions: profile.dimensions },
    chunking: {
      targetChars: args.target,
      overlapChars: args.overlap,
      minChars: args.minChars,
      tableRows: args.tableRows,
      headingPrefix: args.headingPrefix,
    },
    corpus: { documents: corpus.size, sha256: corpusHash(corpus) },
    goldenSet: {
      sha256: sha256(goldenRaw),
      answerable: results.filter((r) => r.answerable).length,
      negatives: results.filter((r) => !r.answerable).length,
    },
    chunkStats: stats,
    ranking: {
      all: rankingMetrics(results, KS),
      lexical: rankingMetrics(results.filter((r) => r.style === "lexical"), KS),
      paraphrase: rankingMetrics(results.filter((r) => r.style === "paraphrase"), KS),
    },
    sweep: sweepMinScore(results, THRESHOLDS, CONTEXT_K),
    scores: {
      answerableTop1: distribution(top1(true)),
      negativeTop1: distribution(top1(false)),
    },
    misses: results.filter((r) => r.answerable && r.firstRelevantRank === null).map((r) => r.id),
    perQuestion: results.map((r) => ({
      id: r.id,
      style: r.style,
      answerable: r.answerable,
      firstRelevantRank: r.firstRelevantRank,
      top: r.ranked.slice(0, CONTEXT_K).map((c) => {
        const chunk = chunks[c.chunkIndex];
        return {
          documentId: chunk?.documentId ?? "?",
          chunkIndex: chunk?.chunkIndex ?? -1,
          score: Number(c.score.toFixed(4)),
          relevant: c.relevant,
        };
      }),
    })),
  };

  await mkdir(REPORT_DIR, { recursive: true });
  const base = path.join(REPORT_DIR, `${createdAt.replace(/[:.]/g, "-")}-${args.label}`);
  const markdown = markdownReport(report);
  await writeFile(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(`${base}.md`, markdown);
  console.log(`\n${markdown}\nreport: ${path.relative(ROOT, base)}.{json,md}`);
}

try {
  await main();
} catch (error) {
  console.error("rag-eval failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
