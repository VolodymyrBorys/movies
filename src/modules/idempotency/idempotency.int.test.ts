import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DatabaseError } from "pg";
import { app } from "../../app.ts";
import { PG } from "../../infrastructure/postgres.ts";
import { signedIn } from "../../test/http-auth.ts";
import { createTestSession } from "../../test/integration-auth.ts";
import {
  insertMovie,
  outboxRows,
  resetState,
  startInfrastructure,
  stopInfrastructure,
} from "../../test/integration-db.ts";
import { usersRepository } from "../auth/users.repository.ts";
import { moviesRepository } from "../movies/movies.repository.ts";
import { createdMovieResponse } from "../movies/movies.responses.ts";
import {
  hashIdempotentRequest,
  runIdempotent,
  type IdempotencyContext,
} from "./idempotency.ts";

// P10.7 against real PostgreSQL (migrated schema): what the mocked tests cannot prove —
// the claim statement matches the schema/constraints, a concurrent duplicate really waits on
// the primary key and then replays, the wait is bounded by lock_timeout, a rollback frees the
// key, expired rows are taken over, keys are per user.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const TEST_PASSWORD_HASH =
  "$scrypt$ln=10,r=8,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

async function createUser(): Promise<string> {
  const user = await usersRepository.createUser({
    email: `idem-${Math.random().toString(36).slice(2)}@test.io`,
    passwordHash: TEST_PASSWORD_HASH,
    role: "admin",
  });
  return user.id;
}

const NEW_MOVIE = {
  title: "Arrival",
  description: null,
  releaseYear: 2016,
  durationMinutes: 116,
  status: "draft",
};

function createContext(userId: string, key: string, title = NEW_MOVIE.title): IdempotencyContext {
  return {
    userId,
    key,
    route: "movies_create",
    requestHash: hashIdempotentRequest({
      route: "movies_create",
      resourceId: null,
      body: { ...NEW_MOVIE, title },
      ifMatch: null,
    }),
  };
}

/** runIdempotent(create) whose work can be held open until `release` is called. */
function heldCreate(context: IdempotencyContext, options: { fail?: boolean } = {}) {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const inside = new Promise<void>((resolve) => (started = resolve));

  const done = runIdempotent(
    context,
    async (client) => {
      const movie = await moviesRepository.createMovie(NEW_MOVIE, client);
      started();
      await gate;
      if (options.fail) throw new Error("original failed after its write");
      return movie;
    },
    createdMovieResponse,
  );
  return { done, inside, release };
}

function plainCreate(context: IdempotencyContext) {
  return runIdempotent(
    context,
    (client) => moviesRepository.createMovie(NEW_MOVIE, client),
    createdMovieResponse,
  );
}

async function movieCount(): Promise<number> {
  const { rows } = await PG.writeQuery<{ n: string }>("SELECT count(*) AS n FROM movies");
  return Number(rows[0]?.n);
}

async function keyCount(): Promise<number> {
  const { rows } = await PG.writeQuery<{ n: string }>("SELECT count(*) AS n FROM idempotency_keys");
  return Number(rows[0]?.n);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Idempotency-Key over HTTP (real PG + session)", () => {
  let api: ReturnType<typeof signedIn>;
  beforeEach(async () => {
    api = signedIn(app, await createTestSession("admin"));
  });

  const body = { title: "Arrival", releaseYear: 2016, durationMinutes: 116 };

  // Equal as JSON, not byte-equal: jsonb stores object keys in its own order (LAB note in
  // docs/learning/current-phase.md → P10.7 step b).
  it("a retried POST creates one movie and one outbox row; the retry replays an equal response", async () => {
    const first = await api.post("/v1/movies").set("Idempotency-Key", "post-1").send(body);
    const second = await api.post("/v1/movies").set("Idempotency-Key", "post-1").send(body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.headers.location).toBe(first.headers.location);
    expect(second.headers.etag).toBe(first.headers.etag);
    expect(second.body).toEqual(first.body);
    expect(await movieCount()).toBe(1);
    expect(await outboxRows()).toHaveLength(1);
  });

  it("the same key with another body is 422 and writes nothing", async () => {
    await api.post("/v1/movies").set("Idempotency-Key", "post-2").send(body);

    const res = await api
      .post("/v1/movies")
      .set("Idempotency-Key", "post-2")
      .send({ ...body, title: "Other" });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await movieCount()).toBe(1);
  });

  it("a retried PATCH commits once: version + 1, not + 2", async () => {
    const id = await insertMovie({ createdAt: "2026-01-01T00:00:00Z", version: 3 });

    const first = await api.patch(`/v1/movies/${id}`).set("Idempotency-Key", "patch-1").send({ status: "published" });
    const second = await api.patch(`/v1/movies/${id}`).set("Idempotency-Key", "patch-1").send({ status: "published" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.body.data.version).toBe(4);
    const current = await api.get(`/v1/movies/${id}`);
    expect(current.body.data.version).toBe(4);
    expect(await outboxRows()).toHaveLength(1);
  });

  it("a 412 is not stored: no key row, a retry re-evaluates", async () => {
    const id = await insertMovie({ createdAt: "2026-01-01T00:00:00Z", version: 3 });

    const res = await api
      .patch(`/v1/movies/${id}`)
      .set("Idempotency-Key", "patch-2")
      .set("If-Match", '"1"')
      .send({ status: "published" });

    expect(res.status).toBe(412);
    expect(await keyCount()).toBe(0);
  });

  it("a retried DELETE gets the stored 204, not 404", async () => {
    const id = await insertMovie({ createdAt: "2026-01-01T00:00:00Z" });

    await api.delete(`/v1/movies/${id}`).set("Idempotency-Key", "del-1");
    const second = await api.delete(`/v1/movies/${id}`).set("Idempotency-Key", "del-1");
    const withoutKey = await api.delete(`/v1/movies/${id}`);

    expect(second.status).toBe(204);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(withoutKey.status).toBe(404);
  });
});

describe("runIdempotent concurrency (real PG)", () => {
  it("a duplicate that arrives while the original is in flight waits, then replays", async () => {
    const userId = await createUser();
    const context = createContext(userId, "race-1");
    const original = heldCreate(context);
    await original.inside; // the key row is inserted, the transaction is open

    const duplicate = plainCreate(context);
    await sleep(100); // well under lock_timeout (500 ms default)
    original.release();

    const [first, second] = await Promise.all([original.done, duplicate]);

    expect(first.kind).toBe("executed");
    expect(second.kind).toBe("replayed");
    if (first.kind !== "executed" || second.kind !== "replayed") return;
    expect(second.response).toEqual(JSON.parse(JSON.stringify(createdMovieResponse(first.value))));
    expect(await movieCount()).toBe(1);
  });

  it("the wait is bounded by lock_timeout: the duplicate fails with 55P03 (→ 503 RESOURCE_LOCKED)", async () => {
    const userId = await createUser();
    const context = createContext(userId, "race-2");
    const original = heldCreate(context);
    await original.inside;

    const duplicate = plainCreate(context);
    const error = await duplicate.then(
      () => null,
      (e: unknown) => e,
    );
    original.release();
    await original.done;

    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("55P03");
    expect(await movieCount()).toBe(1);
  });

  it("when the original rolls back, the waiting duplicate executes itself", async () => {
    const userId = await createUser();
    const context = createContext(userId, "race-3");
    const original = heldCreate(context, { fail: true });
    await original.inside;

    const duplicate = plainCreate(context);
    await sleep(100);
    original.release();

    await expect(original.done).rejects.toThrow("original failed");
    const second = await duplicate;

    expect(second.kind).toBe("executed");
    expect(await movieCount()).toBe(1);
    expect(await keyCount()).toBe(1);
  });

  it("keys are per user: the same key of two users runs twice", async () => {
    const [a, b] = await Promise.all([createUser(), createUser()]);

    const first = await plainCreate(createContext(a, "shared"));
    const second = await plainCreate(createContext(b, "shared"));

    expect(first.kind).toBe("executed");
    expect(second.kind).toBe("executed");
    expect(await movieCount()).toBe(2);
  });

  it("an expired key is taken over by the next request with that key", async () => {
    const userId = await createUser();
    await plainCreate(createContext(userId, "old"));
    await PG.writeQuery(
      `UPDATE idempotency_keys
       SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
       WHERE key = 'old'`,
    );

    // Even another body is accepted: the expired outcome no longer exists for the client.
    const result = await plainCreate(createContext(userId, "old", "Different title"));

    expect(result.kind).toBe("executed");
    expect(await movieCount()).toBe(2);
    const { rows } = await PG.writeQuery<{ expires_at: Date }>(
      "SELECT expires_at FROM idempotency_keys WHERE key = 'old'",
    );
    expect(rows[0]!.expires_at.getTime()).toBeGreaterThan(Date.now());
  });
});
