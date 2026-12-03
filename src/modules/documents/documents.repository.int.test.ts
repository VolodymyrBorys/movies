import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../../infrastructure/postgres.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../../test/integration-db.ts";
import { contentSha256 } from "./document-input.ts";
import { documentsRepository as repo } from "./documents.repository.ts";

// Integration (P7.4): the producer transaction against real PostgreSQL — documents row and
// message_outbox row together, version bumps only on changed content (or force), and the
// CHECK constraints of `documents`.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

interface DocumentRow {
  id: string;
  version: number;
  indexed_version: number;
  failed_version: number | null;
  attempts: number;
  last_error: string | null;
  content: string;
  content_sha256: Buffer;
}

interface MessageRow {
  aggregate_type: string;
  aggregate_id: string;
  routing_key: string;
  payload: { schemaVersion: number; documentId: string; version: number };
}

async function documentRow(source: string): Promise<DocumentRow | undefined> {
  const { rows } = await PG.writeQuery<DocumentRow>(
    "SELECT id, version, indexed_version, failed_version, attempts, last_error, content, content_sha256 FROM documents WHERE source = $1",
    [source],
  );
  return rows[0];
}

async function messages(): Promise<MessageRow[]> {
  const { rows } = await PG.writeQuery<MessageRow>(
    "SELECT aggregate_type, aggregate_id, routing_key, payload FROM message_outbox ORDER BY id",
  );
  return rows;
}

describe("documentsRepository.saveDocument", () => {
  it("creates version 1 and enqueues document.ingest.requested in the same transaction", async () => {
    const result = await repo.saveDocument({ source: "docs/a.md", content: "# A\n\none" });

    expect(result).toMatchObject({ kind: "created", version: 1 });
    const row = await documentRow("docs/a.md");
    expect(row).toMatchObject({ id: result.documentId, version: 1, indexed_version: 0, content: "# A\n\none" });
    expect(row?.content_sha256.equals(contentSha256("# A\n\none"))).toBe(true);
    expect(await messages()).toEqual([
      {
        aggregate_type: "document",
        aggregate_id: result.documentId,
        routing_key: "document.ingest.requested",
        payload: { schemaVersion: 1, documentId: result.documentId, version: 1 },
      },
    ]);
  });

  it("same content again → unchanged, no new version, no message", async () => {
    const created = await repo.saveDocument({ source: "docs/a.md", content: "one" });
    const again = await repo.saveDocument({ source: "docs/a.md", content: "one" });

    expect(again).toEqual({ kind: "unchanged", documentId: created.documentId, version: 1 });
    expect(await messages()).toHaveLength(1);
  });

  it("changed content → next version, failure state cleared, one more message", async () => {
    const created = await repo.saveDocument({ source: "docs/a.md", content: "one" });
    // As if the worker had given up on version 1.
    await PG.writeQuery(
      "UPDATE documents SET failed_version = 1, attempts = 5, last_error = 'boom' WHERE id = $1",
      [created.documentId],
    );

    const updated = await repo.saveDocument({ source: "docs/a.md", content: "two" });

    expect(updated).toEqual({ kind: "updated", documentId: created.documentId, version: 2 });
    expect(await documentRow("docs/a.md")).toMatchObject({
      version: 2,
      failed_version: null,
      attempts: 0,
      last_error: null,
      content: "two",
    });
    expect((await messages()).map((m) => m.payload.version)).toEqual([1, 2]);
  });

  it("force → next version for the same content (re-index)", async () => {
    await repo.saveDocument({ source: "docs/a.md", content: "one" });
    const forced = await repo.saveDocument({ source: "docs/a.md", content: "one", force: true });

    expect(forced).toMatchObject({ kind: "updated", version: 2 });
    expect(await messages()).toHaveLength(2);
  });

  it("concurrent saves of different contents → distinct versions, one message each", async () => {
    await repo.saveDocument({ source: "docs/a.md", content: "zero" });

    const results = await Promise.all(
      ["one", "two", "three"].map((content) => repo.saveDocument({ source: "docs/a.md", content })),
    );

    expect(results.map((r) => r.version).sort()).toEqual([2, 3, 4]);
    expect((await messages()).map((m) => m.payload.version)).toEqual([1, 2, 3, 4]);
    expect(await documentRow("docs/a.md")).toMatchObject({ version: 4 });
  });

  it("rolls back the document when the outbox insert fails", async () => {
    // Simulates the outbox failing inside the same transaction (constraint violation).
    await PG.writeQuery(
      "ALTER TABLE message_outbox ADD CONSTRAINT test_no_documents CHECK (aggregate_type <> 'document') NOT VALID",
    );
    try {
      await expect(repo.saveDocument({ source: "docs/a.md", content: "one" })).rejects.toThrow();
      expect(await documentRow("docs/a.md")).toBeUndefined();
    } finally {
      await PG.writeQuery("ALTER TABLE message_outbox DROP CONSTRAINT test_no_documents");
    }
  });
});

describe("documents CHECK constraints", () => {
  it.each([
    ["sha256 length", "INSERT INTO documents (source, content, content_sha256) VALUES ('a', 'x', '\\x00')"],
    ["empty content", "INSERT INTO documents (source, content, content_sha256) VALUES ('a', '  ', sha256('x'))"],
    ["indexed_version > version", "INSERT INTO documents (source, content, content_sha256, indexed_version, indexed_at, indexed_chunks, indexed_collection) VALUES ('a', 'x', sha256('x'), 2, now(), 1, 'c')"],
    ["indexed without description", "INSERT INTO documents (source, content, content_sha256, indexed_version) VALUES ('a', 'x', sha256('x'), 1)"],
    ["failed_version not newer than indexed", "INSERT INTO documents (source, content, content_sha256, indexed_version, indexed_at, indexed_chunks, indexed_collection, failed_version) VALUES ('a', 'x', sha256('x'), 1, now(), 1, 'c', 1)"],
    ["half a lease", "INSERT INTO documents (source, content, content_sha256, locked_by) VALUES ('a', 'x', sha256('x'), 'w')"],
  ])("rejects %s", async (_name, sql) => {
    // Test constants, never input.
    await expect(PG.writeQuery(sql)).rejects.toMatchObject({ code: "23514" });
  });
});
