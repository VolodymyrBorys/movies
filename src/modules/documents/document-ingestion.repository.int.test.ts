import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PG } from "../../infrastructure/postgres.ts";
import { resetState, startInfrastructure, stopInfrastructure } from "../../test/integration-db.ts";
import {
  documentIngestionRepository as repo,
  type DocumentClaimResult,
} from "./document-ingestion.repository.ts";
import { documentsRepository } from "./documents.repository.ts";

// Integration (P7.4 step 4): the consumer's state transitions on `documents` against real
// PostgreSQL — claim decisions under the row lock, lease guard, version races with the
// producer, and the CHECK constraints those transitions must satisfy.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const OPTIONS = { workerId: "document-consumer-int", leaseSeconds: 60, maxAttempts: 3 };
const INDEXED = { chunkCount: 2, collection: "technical_documents_nomic" };

interface Row {
  version: number;
  indexed_version: number;
  indexed_chunks: number | null;
  indexed_collection: string | null;
  failed_version: number | null;
  attempts: number;
  locked_by: string | null;
  last_error: string | null;
}

async function row(id: string): Promise<Row> {
  const { rows } = await PG.writeQuery<Row>(
    `SELECT version, indexed_version, indexed_chunks, indexed_collection, failed_version,
            attempts, locked_by, last_error
     FROM documents WHERE id = $1`,
    [id],
  );
  const found = rows[0];
  if (!found) throw new Error(`no document ${id}`);
  return found;
}

async function save(content = "# Doc\n\nversion one", source = "docs/a.md"): Promise<string> {
  return (await documentsRepository.saveDocument({ source, content })).documentId;
}

function leaseToken(claim: DocumentClaimResult): string {
  if (claim.kind !== "claimed") throw new Error(`expected claimed, got ${claim.kind}`);
  return claim.leaseToken;
}

describe("documentIngestionRepository.claim", () => {
  it("claims the current version: one attempt, a lease, the stored content", async () => {
    const id = await save();

    const claim = await repo.claim(id, 1, OPTIONS);

    expect(claim).toMatchObject({
      kind: "claimed",
      attempts: 1,
      source: "docs/a.md",
      content: "# Doc\n\nversion one",
    });
    expect(leaseToken(claim)).toMatch(/^document-consumer-int:/);
    expect(await row(id)).toMatchObject({ attempts: 1, locked_by: leaseToken(claim) });
  });

  it("missing row → missing", async () => {
    expect(await repo.claim("0b8a4c1e-9d2f-4a3b-8c5d-6e7f8091a2b3", 1, OPTIONS)).toEqual({ kind: "missing" });
  });

  it("message version above the row → invalid_version; below → superseded (no write)", async () => {
    const id = await save();
    await save("# Doc\n\nversion two");

    expect(await repo.claim(id, 3, OPTIONS)).toEqual({
      kind: "invalid_version",
      messageVersion: 3,
      currentVersion: 2,
    });
    expect(await repo.claim(id, 1, OPTIONS)).toEqual({
      kind: "superseded",
      messageVersion: 1,
      currentVersion: 2,
    });
    expect(await row(id)).toMatchObject({ attempts: 0, locked_by: null });
  });

  it("live lease → lease_busy; only one of several concurrent claims wins", async () => {
    const id = await save();

    const claims = await Promise.all(Array.from({ length: 5 }, () => repo.claim(id, 1, OPTIONS)));

    expect(claims.filter((claim) => claim.kind === "claimed")).toHaveLength(1);
    expect(claims.filter((claim) => claim.kind === "lease_busy")).toHaveLength(4);
    expect((await row(id)).attempts).toBe(1);
  });

  it("an expired lease is taken over; the old holder's complete is refused", async () => {
    const id = await save();
    const first = leaseToken(await repo.claim(id, 1, OPTIONS));
    await PG.writeQuery("UPDATE documents SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);

    const second = await repo.claim(id, 1, OPTIONS);

    expect(second).toMatchObject({ kind: "claimed", attempts: 2 });
    expect(await repo.complete(id, first, { version: 1, ...INDEXED })).toBe(false);
    expect(await repo.complete(id, leaseToken(second), { version: 1, ...INDEXED })).toBe(true);
  });

  it("attempts used up → exhausted, version marked failed, lease cleared", async () => {
    const id = await save();
    await PG.writeQuery("UPDATE documents SET attempts = 3 WHERE id = $1", [id]);

    expect(await repo.claim(id, 1, OPTIONS)).toEqual({ kind: "exhausted", attempts: 3 });
    expect(await row(id)).toMatchObject({
      failed_version: 1,
      locked_by: null,
      last_error: "attempts exhausted (3/3)",
    });
    expect(await repo.claim(id, 1, OPTIONS)).toEqual({ kind: "duplicate", reason: "failed" });
  });
});

describe("documentIngestionRepository transitions", () => {
  it("complete records the indexed version and clears the lease; a redelivery is a duplicate", async () => {
    const id = await save();
    const token = leaseToken(await repo.claim(id, 1, OPTIONS));

    expect(await repo.complete(id, token, { version: 1, ...INDEXED })).toBe(true);

    expect(await row(id)).toMatchObject({
      indexed_version: 1,
      indexed_chunks: 2,
      indexed_collection: "technical_documents_nomic",
      locked_by: null,
      last_error: null,
    });
    expect(await repo.claim(id, 1, OPTIONS)).toEqual({ kind: "duplicate", reason: "indexed" });
  });

  it("complete after the producer saved a newer version keeps that one pending", async () => {
    const id = await save();
    const token = leaseToken(await repo.claim(id, 1, OPTIONS));
    await save("# Doc\n\nversion two");

    expect(await repo.complete(id, token, { version: 1, ...INDEXED })).toBe(true);

    expect(await row(id)).toMatchObject({ version: 2, indexed_version: 1, locked_by: null });
    expect(await repo.claim(id, 2, OPTIONS)).toMatchObject({
      kind: "claimed",
      content: "# Doc\n\nversion two",
    });
  });

  it("release keeps the attempt and stores the error; releaseForShutdown refunds it", async () => {
    const id = await save();
    const first = leaseToken(await repo.claim(id, 1, OPTIONS));

    expect(await repo.release(id, first, "Qdrant 503")).toBe(true);
    expect(await row(id)).toMatchObject({ attempts: 1, locked_by: null, last_error: "Qdrant 503" });

    const second = leaseToken(await repo.claim(id, 1, OPTIONS));
    expect(await repo.releaseForShutdown(id, second)).toBe(true);
    expect(await row(id)).toMatchObject({ attempts: 1, locked_by: null });
    expect(await repo.release(id, second, "late")).toBe(false);
  });

  it("fail marks the current version failed; a new version clears it and is claimable", async () => {
    const id = await save();
    const token = leaseToken(await repo.claim(id, 1, OPTIONS));

    expect(await repo.fail(id, token, 1, "Chunk 0 has empty content")).toBe(true);
    expect(await row(id)).toMatchObject({ failed_version: 1, locked_by: null });
    expect(await repo.claim(id, 1, OPTIONS)).toEqual({ kind: "duplicate", reason: "failed" });

    await save("# Doc\n\nversion two");
    expect(await row(id)).toMatchObject({ version: 2, failed_version: null, attempts: 0 });
    expect(await repo.claim(id, 2, OPTIONS)).toMatchObject({ kind: "claimed", attempts: 1 });
  });

  it("fail after the producer saved a newer version does not mark the newer one failed", async () => {
    const id = await save();
    const token = leaseToken(await repo.claim(id, 1, OPTIONS));
    await save("# Doc\n\nversion two");

    expect(await repo.fail(id, token, 1, "permanent")).toBe(true);

    expect(await row(id)).toMatchObject({ version: 2, failed_version: null, locked_by: null });
  });
});
