// Queue ingestion producer (P7.4): saves documents into PostgreSQL (`documents`) and enqueues
// `document.ingest.requested` in message_outbox — the worker's outbox relay publishes it,
// the ingestion consumer chunks, embeds and indexes it. Nothing is embedded or indexed here.
//
// Run (owner; writes PostgreSQL):
//   node --env-file-if-exists=.env scripts/ingest-documents.ts eval/corpus
//   node --env-file-if-exists=.env scripts/ingest-documents.ts docs/progress/rag.md --force
// Arguments: files (any text file) and/or directories (*.md, recursively).
// Options:
//   --force    new version even for unchanged content: re-index after a chunking or
//              embedding-profile change, or retry a failed version
//   --dry-run  read and validate only, no database
//
// Source = path relative to the current directory, `/`-separated: run from the repo root so
// the same file always maps to the same document. Unchanged content (SHA-256) → "unchanged",
// no message: re-running is safe.

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  MAX_DOCUMENT_BYTES,
  validateDocumentInput,
} from "../src/modules/documents/document-input.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    force: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
  },
});

async function collectFiles(target: string): Promise<string[]> {
  const info = await stat(target);
  if (info.isFile()) return [target];
  if (!info.isDirectory()) return [];

  const entries = await readdir(target, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

function toSource(file: string): string {
  const relative = path.relative(process.cwd(), path.resolve(file));
  // A `../` source would change with the directory the script runs from → duplicates.
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`${file} is outside the current directory (run from the repo root)`);
  }
  return relative.split(path.sep).join("/");
}

async function main(): Promise<void> {
  if (positionals.length === 0) {
    throw new Error("usage: ingest-documents.ts <file|dir>... [--force] [--dry-run]");
  }

  const files = [...new Set((await Promise.all(positionals.map(collectFiles))).flat())];
  if (files.length === 0) {
    throw new Error("no files found");
  }

  const dryRun = values["dry-run"];
  // Loaded only for a real run: importing PostgreSQL validates the PG_* env (fail-fast).
  const db = dryRun
    ? null
    : {
        PG: (await import("../src/infrastructure/postgres.ts")).PG,
        repository: (await import("../src/modules/documents/documents.repository.ts"))
          .documentsRepository,
      };
  await db?.PG.start();

  let failed = 0;
  try {
    for (const file of files) {
      let source = file;
      try {
        source = toSource(file);
        // Size before reading: don't load a huge file just to reject it.
        if ((await stat(file)).size > MAX_DOCUMENT_BYTES) {
          throw new Error(`larger than ${MAX_DOCUMENT_BYTES} bytes`);
        }
        const content = await readFile(file, "utf8");
        const input = { source, content, force: values.force };

        if (db === null) {
          validateDocumentInput(input);
          console.log(`ok         ${source}`);
          continue;
        }

        const result = await db.repository.saveDocument(input);
        console.log(`${result.kind.padEnd(10)} ${source}  v${result.version}  ${result.documentId}`);
      } catch (error: unknown) {
        failed++;
        console.error(`error      ${source}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await db?.PG.closeConnection();
  }

  console.log(`${files.length} file(s), ${failed} failed${dryRun ? " (dry run)" : ""}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error("Ingestion failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
