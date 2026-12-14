// App-level write idempotency (P10.7; decisions: docs/learning/current-phase.md).
//
// A client sends `Idempotency-Key: <key>` with a write. The key, scoped to the user, is claimed
// by the FIRST statement of the write transaction; the 2xx outcome is stored in the same
// transaction before COMMIT. A retry with the same key and the same request gets the stored
// outcome back (nothing is written again); the same key with another request gets 422.
//
// Concurrency ("key-first"): a duplicate that arrives while the original is in flight blocks
// on the primary key of `idempotency_keys` inside its INSERT ... ON CONFLICT until the original
// commits (→ replay) or rolls back (→ it executes itself). The wait is bounded by the pool's
// lock_timeout (PG_LOCK_TIMEOUT_MS) → 55P03 → 503 RESOURCE_LOCKED + Retry-After (errorHandler).
// No committed "pending" state is needed: every side effect of these writes (row, version,
// cache-invalidation outbox row) is in this one PostgreSQL transaction.
//
// LAB: simplified — production would also keep a request fingerprint per tenant/API version,
// expose the key's state for debugging, and decide whether 4xx/5xx outcomes are replayed.

import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { PG } from "../../infrastructure/postgres.ts";
import {
  idempotencyRequestsTotal,
  type IdempotencyOutcome,
  type IdempotencyRoute,
} from "../../infrastructure/metrics.ts";
import { AppError } from "../../utils/errors.ts";

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
export const IDEMPOTENT_REPLAYED_HEADER = "Idempotent-Replayed";

/** How long an outcome is replayed. Expired rows are taken over by the next request. */
export const IDEMPOTENCY_KEY_TTL_SECONDS = 24 * 60 * 60;

// Same rule as the DB CHECK idempotency_keys_key_shape: printable ASCII without space.
// Two `Idempotency-Key` headers are joined by Node with ", " → contains a space → 400.
const KEY_SHAPE = /^[!-~]{1,255}$/;

/** Route templates stored with the key (debugging) and hashed into the request. */
export const IDEMPOTENCY_ROUTE_TEMPLATES: Readonly<Record<IdempotencyRoute, string>> = {
  movies_create: "POST /v1/movies",
  movies_update: "PATCH /v1/movies/:id",
  movies_delete: "DELETE /v1/movies/:id",
};

export interface IdempotencyContext {
  userId: string;
  key: string;
  route: IdempotencyRoute;
  /** sha256 of the request (see hashIdempotentRequest). */
  requestHash: Buffer;
}

/** What is replayed: status, body (null = no body) and the replayable headers. */
export interface StoredResponse {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
}

export type IdempotentResult<T> =
  | { kind: "executed"; value: T }
  | { kind: "replayed"; response: StoredResponse };

export class InvalidIdempotencyKeyError extends AppError {
  constructor() {
    super(
      `${IDEMPOTENCY_KEY_HEADER} must be 1-255 printable ASCII characters without spaces`,
      { code: "VALIDATION_ERROR", statusCode: 400 },
    );
    this.name = "InvalidIdempotencyKeyError";
  }
}

export class IdempotencyKeyReusedError extends AppError {
  constructor() {
    super(
      `${IDEMPOTENCY_KEY_HEADER} was already used for a different request; use a new key`,
      { code: "IDEMPOTENCY_KEY_REUSED", statusCode: 422 },
    );
    this.name = "IdempotencyKeyReusedError";
  }
}

/** null when the header is absent (no idempotency). Throws on a malformed key. */
export function parseIdempotencyKey(header: string | undefined): string | null {
  if (header === undefined) return null;
  if (!KEY_SHAPE.test(header)) throw new InvalidIdempotencyKeyError();
  return header;
}

export interface IdempotentRequest {
  route: IdempotencyRoute;
  /** `:id` of the route, null for a collection route. */
  resourceId: string | null;
  /** The validated body (Zod output: fixed key order, defaults applied), null without one. */
  body: unknown;
  /** The parsed precondition (parseIfMatch output), null without one. */
  ifMatch: unknown;
}

/**
 * Fingerprint of everything that decides what the write does. The parsed forms are hashed, not
 * raw text: `{"a":1, "b":2}` and `{"b":2,"a":1}` are the same request.
 */
export function hashIdempotentRequest(request: IdempotentRequest): Buffer {
  const canonical = JSON.stringify([
    IDEMPOTENCY_ROUTE_TEMPLATES[request.route],
    request.resourceId,
    request.body ?? null,
    request.ifMatch ?? null,
  ]);
  return createHash("sha256").update(canonical).digest();
}

interface StoredKeyRow {
  request_hash: Buffer;
  status_code: number | null;
  response_body: unknown;
  response_headers: Record<string, string>;
}

/** true = this transaction owns the key (new, or taken over after expiry). */
async function claimKey(client: PoolClient, context: IdempotencyContext): Promise<boolean> {
  // ON CONFLICT DO UPDATE ... WHERE: an expired row is taken over atomically; a live row is
  // left alone (no row returned, but it is locked until this transaction ends). Either way a
  // concurrent in-flight insert of the same key makes this statement wait for its outcome.
  const result = await client.query(
    `
      INSERT INTO idempotency_keys (user_id, key, request_hash, route, expires_at)
      VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
      ON CONFLICT (user_id, key) DO UPDATE
        SET request_hash = EXCLUDED.request_hash,
            route = EXCLUDED.route,
            status_code = NULL,
            response_body = NULL,
            response_headers = '{}'::jsonb,
            created_at = now(),
            expires_at = EXCLUDED.expires_at
        WHERE idempotency_keys.expires_at <= now()
      RETURNING 1
    `,
    [
      context.userId,
      context.key,
      context.requestHash,
      IDEMPOTENCY_ROUTE_TEMPLATES[context.route],
      IDEMPOTENCY_KEY_TTL_SECONDS,
    ],
  );
  return result.rows.length > 0;
}

async function readStoredKey(client: PoolClient, context: IdempotencyContext): Promise<StoredKeyRow> {
  const result = await client.query<StoredKeyRow>(
    `
      SELECT request_hash, status_code, response_body, response_headers
      FROM idempotency_keys
      WHERE user_id = $1 AND key = $2
    `,
    [context.userId, context.key],
  );
  const row = result.rows[0];
  if (!row) {
    // claimKey returned nothing, so a live row conflicted and is locked by this transaction.
    throw new Error("Idempotency key conflicted but its row is missing");
  }
  return row;
}

async function storeOutcome(
  client: PoolClient,
  context: IdempotencyContext,
  response: StoredResponse,
): Promise<void> {
  await client.query(
    `
      UPDATE idempotency_keys
      SET status_code = $3,
          response_body = $4::jsonb,
          response_headers = $5::jsonb
      WHERE user_id = $1 AND key = $2
    `,
    [
      context.userId,
      context.key,
      response.statusCode,
      response.body === null ? null : JSON.stringify(response.body),
      JSON.stringify(response.headers),
    ],
  );
}

async function releaseKey(client: PoolClient, context: IdempotencyContext): Promise<void> {
  await client.query("DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2", [
    context.userId,
    context.key,
  ]);
}

/**
 * Runs `work` in one transaction. Without a context it is a plain transaction. With one, the
 * key is claimed first; `toStoredResponse` maps the result to the outcome to store (2xx) or to
 * null (nothing written, e.g. 404/412 — the key is released so a retry re-evaluates).
 */
export async function runIdempotent<T>(
  context: IdempotencyContext | null,
  work: (client: PoolClient) => Promise<T>,
  toStoredResponse: (value: T) => StoredResponse | null,
): Promise<IdempotentResult<T>> {
  if (context === null) {
    return { kind: "executed", value: await PG.transaction(work) };
  }

  // An object, not a `let`: TS keeps a narrowed `let` narrowed across the callback assignments.
  const state: { outcome: IdempotencyOutcome } = { outcome: "executed" };

  try {
    const result = await PG.transaction(async (client): Promise<IdempotentResult<T>> => {
      if (!(await claimKey(client, context))) {
        const stored = await readStoredKey(client, context);

        if (!stored.request_hash.equals(context.requestHash)) {
          state.outcome = "key_reused";
          throw new IdempotencyKeyReusedError();
        }
        if (stored.status_code === null) {
          // A committed row always has an outcome (set before COMMIT); the DB doesn't enforce it.
          throw new Error("Committed idempotency key has no stored outcome");
        }

        state.outcome = "replayed";
        return {
          kind: "replayed",
          response: {
            statusCode: stored.status_code,
            body: stored.response_body,
            headers: stored.response_headers,
          },
        };
      }

      const value = await work(client);
      const response = toStoredResponse(value);

      if (response === null) {
        state.outcome = "not_stored";
        await releaseKey(client, context);
      } else {
        await storeOutcome(client, context, response);
      }
      return { kind: "executed", value };
    });

    idempotencyRequestsTotal.inc({ route: context.route, outcome: state.outcome });
    return result;
  } catch (error) {
    if (state.outcome === "key_reused") {
      idempotencyRequestsTotal.inc({ route: context.route, outcome: "key_reused" });
    }
    throw error;
  }
}
