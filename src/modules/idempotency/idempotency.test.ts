import { beforeEach, describe, expect, it, vi } from "vitest";

// runIdempotent with a scripted transaction client: proves which statements run in which
// order and what is returned/counted. Real locking and conflict waits: idempotency.int.test.ts.

vi.mock("../../infrastructure/postgres.ts", () => ({
  PG: { transaction: vi.fn() },
}));

const { PG } = await import("../../infrastructure/postgres.ts");
const {
  hashIdempotentRequest,
  parseIdempotencyKey,
  runIdempotent,
  IdempotencyKeyReusedError,
  InvalidIdempotencyKeyError,
} = await import("./idempotency.ts");
const { idempotencyRequestsTotal } = await import("../../infrastructure/metrics.ts");
const { metricValue } = await import("../../test/metric-value.ts");

const transaction = vi.mocked(PG.transaction);

const USER = "11111111-1111-4111-8111-111111111111";
const REQUEST = { route: "movies_update", resourceId: "m1", body: { status: "published" }, ifMatch: null } as const;
const HASH = hashIdempotentRequest(REQUEST);
const CONTEXT = { userId: USER, key: "k-1", route: "movies_update", requestHash: HASH } as const;
const STORED = { statusCode: 200, body: { data: { id: "m1", version: 2 } }, headers: { ETag: '"2"' } };

/** Client whose claim INSERT returns `claimed` rows and whose SELECT returns `stored`. */
function scriptClient(claimed: boolean, stored?: Record<string, unknown>) {
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (/INSERT INTO idempotency_keys/.test(sql)) return { rows: claimed ? [{ "?column?": 1 }] : [] };
    if (/SELECT request_hash/.test(sql)) return { rows: stored ? [stored] : [] };
    return { rows: [] };
  });
  transaction.mockImplementation(async (callback) => callback({ query } as never));
  return query;
}

async function outcomeCount(outcome: string): Promise<number> {
  return metricValue(idempotencyRequestsTotal, { route: "movies_update", outcome });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("parseIdempotencyKey", () => {
  it("returns null without the header", () => {
    expect(parseIdempotencyKey(undefined)).toBeNull();
  });

  it.each([["a"], ["550e8400-e29b-41d4-a716-446655440000"], ["x".repeat(255)], ["!~:/+="]])(
    "accepts %j",
    (key) => {
      expect(parseIdempotencyKey(key)).toBe(key);
    },
  );

  // "a, b" is what Node makes of two Idempotency-Key headers.
  it.each([[""], ["x".repeat(256)], ["has space"], ["a, b"], ["ключ"], ["tab\t"]])(
    "rejects %j with 400",
    (key) => {
      expect(() => parseIdempotencyKey(key)).toThrow(InvalidIdempotencyKeyError);
    },
  );
});

describe("hashIdempotentRequest", () => {
  it("is stable for the same request and 32 bytes long", () => {
    expect(hashIdempotentRequest({ ...REQUEST })).toEqual(HASH);
    expect(HASH).toHaveLength(32);
  });

  it.each([
    ["route", { ...REQUEST, route: "movies_delete" }],
    ["resource id", { ...REQUEST, resourceId: "m2" }],
    ["body", { ...REQUEST, body: { status: "draft" } }],
    ["precondition", { ...REQUEST, ifMatch: { kind: "versions", versions: [1] } }],
  ] as const)("changes with the %s", (_name, other) => {
    expect(hashIdempotentRequest(other).equals(HASH)).toBe(false);
  });
});

describe("runIdempotent", () => {
  it("without a context runs a plain transaction and touches no key", async () => {
    const query = scriptClient(true);
    const work = vi.fn(async () => "value");

    const result = await runIdempotent(null, work, () => STORED);

    expect(result).toEqual({ kind: "executed", value: "value" });
    expect(work).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  it("claims the key first, runs the work, stores the outcome in the same transaction", async () => {
    const query = scriptClient(true);
    const before = await outcomeCount("executed");
    const work = vi.fn(async (client: { query: typeof query }) => {
      await client.query("UPDATE movies ...");
      return "value";
    });

    const result = await runIdempotent(CONTEXT, work as never, () => STORED);

    expect(result).toEqual({ kind: "executed", value: "value" });
    expect(transaction).toHaveBeenCalledTimes(1);
    const sqls = query.mock.calls.map(([sql]) => sql);
    expect(sqls[0]).toMatch(/INSERT INTO idempotency_keys/);
    expect(sqls[0]).toMatch(/ON CONFLICT \(user_id, key\) DO UPDATE[\s\S]*WHERE idempotency_keys\.expires_at <= now\(\)/);
    expect(sqls[1]).toMatch(/UPDATE movies/);
    expect(sqls[2]).toMatch(/UPDATE idempotency_keys/);
    expect(query.mock.calls[0]![1]).toEqual([USER, "k-1", HASH, "PATCH /v1/movies/:id", 86_400]);
    expect(query.mock.calls[2]![1]).toEqual([
      USER,
      "k-1",
      200,
      JSON.stringify(STORED.body),
      JSON.stringify(STORED.headers),
    ]);
    expect(await outcomeCount("executed")).toBe(before + 1);
  });

  it("stores SQL NULL for a response without a body (204)", async () => {
    const query = scriptClient(true);

    await runIdempotent(CONTEXT, async () => "x", () => ({ statusCode: 204, body: null, headers: {} }));

    const update = query.mock.calls.find(([sql]) => /UPDATE idempotency_keys/.test(sql));
    expect(update![1]).toEqual([USER, "k-1", 204, null, "{}"]);
  });

  it("releases the key when the outcome is not stored (404/412) and writes nothing else", async () => {
    const query = scriptClient(true);
    const before = await outcomeCount("not_stored");

    const result = await runIdempotent(CONTEXT, async () => "missing", () => null);

    expect(result).toEqual({ kind: "executed", value: "missing" });
    const sqls = query.mock.calls.map(([sql]) => sql);
    expect(sqls).toHaveLength(2);
    expect(sqls[1]).toMatch(/DELETE FROM idempotency_keys WHERE user_id = \$1 AND key = \$2/);
    expect(await outcomeCount("not_stored")).toBe(before + 1);
  });

  it("replays the stored outcome without running the work", async () => {
    scriptClient(false, {
      request_hash: HASH,
      status_code: 200,
      response_body: STORED.body,
      response_headers: STORED.headers,
    });
    const before = await outcomeCount("replayed");
    const work = vi.fn(async () => "value");

    const result = await runIdempotent(CONTEXT, work, () => STORED);

    expect(result).toEqual({ kind: "replayed", response: STORED });
    expect(work).not.toHaveBeenCalled();
    expect(await outcomeCount("replayed")).toBe(before + 1);
  });

  it("rejects the same key with a different request (422) without running the work", async () => {
    scriptClient(false, {
      request_hash: hashIdempotentRequest({ ...REQUEST, body: { status: "draft" } }),
      status_code: 200,
      response_body: STORED.body,
      response_headers: STORED.headers,
    });
    const before = await outcomeCount("key_reused");
    const work = vi.fn(async () => "value");

    await expect(runIdempotent(CONTEXT, work, () => STORED)).rejects.toBeInstanceOf(
      IdempotencyKeyReusedError,
    );
    expect(work).not.toHaveBeenCalled();
    expect(await outcomeCount("key_reused")).toBe(before + 1);
  });

  it("fails loudly on a committed key without an outcome (app invariant broken)", async () => {
    scriptClient(false, { request_hash: HASH, status_code: null, response_body: null, response_headers: {} });

    await expect(runIdempotent(CONTEXT, async () => "x", () => STORED)).rejects.toThrow(
      /no stored outcome/,
    );
  });

  it("does not count an execution whose transaction failed", async () => {
    scriptClient(true);
    const before = await outcomeCount("executed");

    await expect(
      runIdempotent(CONTEXT, async () => { throw new Error("boom"); }, () => STORED),
    ).rejects.toThrow("boom");
    expect(await outcomeCount("executed")).toBe(before);
  });
});
