// Backfill of movies.rank for the board (logic + decisions: src/modules/movies/rank-backfill.ts).
// Writes PostgreSQL (primary) — run by the owner, AFTER every movies writer runs the
// dual-write code (migration 1797232821405 + repository rank on INSERT / status change).
//
//   SERVICE_NAME=movies-cli node --env-file-if-exists=.env scripts/backfill-movie-rank.ts --dry-run
//   SERVICE_NAME=movies-cli node --env-file-if-exists=.env scripts/backfill-movie-rank.ts
//
// Options:
//   --dry-run          count rows without a rank per status, write nothing
//   --batch-size <n>   rows per keyset batch (default 1000, 1–10000)
//   --pause-ms <n>     pause between batches (default 50; watch replica lag alerts)
//
// Before/after for the HOT question (docs): SELECT n_tup_upd, n_tup_hot_upd, n_dead_tup,
// pg_size_pretty(pg_table_size('movies')) FROM pg_stat_user_tables WHERE relname = 'movies';
// then VACUUM (ANALYZE) movies.
// Exit code 1 when rows are still without a rank at the end (e.g. old code still writing).

import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    "batch-size": { type: "string", default: "1000" },
    "pause-ms": { type: "string", default: "50" },
  },
});

function intOption(name: string, raw: string, min: number, max: number): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new Error(`--${name} must be an integer ${min}–${max}, got "${raw}"`);
  }
  return value;
}

async function main(): Promise<void> {
  const batchSize = intOption("batch-size", values["batch-size"], 1, 10_000);
  const pauseMs = intOption("pause-ms", values["pause-ms"], 0, 60_000);
  const dryRun = values["dry-run"];

  // Imported after argument validation: importing PostgreSQL validates the PG_* env.
  const { PG } = await import("../src/infrastructure/postgres.ts");
  const { backfillMovieRanks } = await import("../src/modules/movies/rank-backfill.ts");
  await PG.start();

  try {
    const result = await backfillMovieRanks({
      batchSize,
      pauseMs,
      dryRun,
      onProgress: (p) =>
        console.log(
          `batches ${p.batches}  scanned ${p.scanned}  updated ${p.updated}  skipped ${p.skipped}  ${(p.elapsedMs / 1000).toFixed(1)} s`,
        ),
    });

    console.log(`start offsets (largest positive rank): ${JSON.stringify(result.startOffsets)}`);
    console.log(`rows without a rank: ${JSON.stringify(result.remainingNull)}${dryRun ? " (dry run)" : ""}`);
    if (!dryRun && Object.values(result.remainingNull).some((count) => count > 0)) {
      console.error("Rows without a rank remain: is old (pre-dual-write) code still writing movies?");
      process.exitCode = 1;
    }
  } finally {
    await PG.closeConnection();
  }
}

main().catch((error: unknown) => {
  console.error("Backfill failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
