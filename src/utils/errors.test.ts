import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { AppError, errorHandler, fromDatabaseError } from "./errors.ts";

// P3.5: database conditions that are not bugs must not surface as 500 INTERNAL_ERROR.

function pgError(code: string, message: string): Error {
  // The class node-postgres throws for server errors (SQLSTATE in `code`).
  const error = new pg.DatabaseError(message, message.length, "error");
  error.code = code;
  return error;
}

const lockTimeout = () => pgError("55P03", "canceling statement due to lock timeout");
const statementTimeout = () => pgError("57014", "canceling statement due to statement timeout");

describe("fromDatabaseError", () => {
  it("lock_timeout (55P03) → 503 RESOURCE_LOCKED, retryable", () => {
    const mapped = fromDatabaseError(lockTimeout());

    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped).toMatchObject({ statusCode: 503, code: "RESOURCE_LOCKED", retryable: true, expose: true });
  });

  it("statement_timeout (57014) → 504 DEPENDENCY_TIMEOUT, not retryable", () => {
    expect(fromDatabaseError(statementTimeout())).toMatchObject({
      statusCode: 504,
      code: "DEPENDENCY_TIMEOUT",
      retryable: false,
      expose: true,
    });
  });

  it("57014 from pg_cancel_backend() is not a timeout: unmapped", () => {
    expect(fromDatabaseError(pgError("57014", "canceling statement due to user request"))).toBeNull();
  });

  it("connection could not be established → 503 DEPENDENCY_UNAVAILABLE, retryable", () => {
    for (const code of ["57P03", "08001", "08004"]) {
      expect(fromDatabaseError(pgError(code, "the database system is shutting down"))).toMatchObject({
        statusCode: 503,
        code: "DEPENDENCY_UNAVAILABLE",
        retryable: true,
        expose: true,
      });
    }
  });

  // Shapes of Node's net errors (not produced by a real socket: `npm test` makes no network
  // calls). The live shape is confirmed by the P1.2 drill.
  it("connection refused, plain or as an AggregateError (localhost → ::1 + 127.0.0.1) → retryable 503", () => {
    const refused = (address: string) =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}:5432`), { code: "ECONNREFUSED" });

    expect(fromDatabaseError(refused("127.0.0.1"))).toMatchObject({ statusCode: 503, retryable: true });
    expect(
      fromDatabaseError(new AggregateError([refused("::1"), refused("127.0.0.1")], "connect ECONNREFUSED")),
    ).toMatchObject({ statusCode: 503, code: "DEPENDENCY_UNAVAILABLE", retryable: true });
    expect(fromDatabaseError(new AggregateError([new Error("x")], "no codes"))).toBeNull();
  });

  it("connection lost mid-request → 503 DEPENDENCY_UNAVAILABLE, not retryable (a write may have committed)", () => {
    for (const code of ["57P01", "57P02", "08000", "08003", "08006"]) {
      expect(fromDatabaseError(pgError(code, "terminating connection"))).toMatchObject({
        statusCode: 503,
        code: "DEPENDENCY_UNAVAILABLE",
        retryable: false,
      });
    }
    expect(fromDatabaseError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toMatchObject({
      statusCode: 503,
      retryable: false,
    });
  });

  it("other errors stay unmapped", () => {
    expect(fromDatabaseError(pgError("23505", "duplicate key value violates unique constraint"))).toBeNull();
    expect(fromDatabaseError(new Error("boom"))).toBeNull();
    expect(fromDatabaseError("timeout exceeded when trying to connect")).toBeNull();
    // Same text but with a SQLSTATE: a server error, not the pool's own timeout.
    expect(fromDatabaseError(pgError("XX000", "timeout exceeded when trying to connect"))).toBeNull();
  });
});

// The pool timeouts have no SQLSTATE and are matched by message: produce them with the
// installed pg-pool (via pg.Pool) and a fake Client, so an upgrade that rewords them fails here.
describe("pool timeouts from the installed pg-pool", () => {
  class ConnectingClient extends EventEmitter {
    connect(callback: (error: Error | null) => void): void {
      setImmediate(() => callback(null));
    }
    end(callback?: () => void): void {
      callback?.();
    }
  }

  /** Never finishes connecting; the pool ends it on connectionTimeoutMillis. */
  class HangingClient extends EventEmitter {
    private pending: ((error: Error | null) => void) | null = null;
    connect(callback: (error: Error | null) => void): void {
      this.pending = callback;
    }
    isConnected(): boolean {
      return false;
    }
    end(callback?: () => void): void {
      this.pending?.(new Error("Connection terminated"));
      this.pending = null;
      callback?.();
    }
  }

  // pg's typings require a real Client class; the fakes cover what pg-pool calls.
  const poolWith = (Client: unknown) =>
    new pg.Pool({ max: 1, connectionTimeoutMillis: 20, Client: Client as typeof pg.Client });

  it("pool full: waiting for a free client times out → 503 DEPENDENCY_UNAVAILABLE", async () => {
    const pool = poolWith(ConnectingClient);
    const held = await pool.connect();

    const error = await pool.connect().then(
      () => null,
      (e: unknown) => e,
    );

    expect(fromDatabaseError(error)).toMatchObject({
      statusCode: 503,
      code: "DEPENDENCY_UNAVAILABLE",
      retryable: true,
    });
    held.release();
    await pool.end();
  });

  it("new connection not established in time → 503 DEPENDENCY_UNAVAILABLE", async () => {
    const pool = poolWith(HangingClient);

    const error = await pool.connect().then(
      () => null,
      (e: unknown) => e,
    );

    expect(fromDatabaseError(error)).toMatchObject({ statusCode: 503, code: "DEPENDENCY_UNAVAILABLE" });
    await pool.end();
  });
});

describe("errorHandler with database errors", () => {
  function run(error: unknown) {
    const log = { error: vi.fn(), warn: vi.fn() };
    const req = { log } as unknown as Request;
    const headers: Record<string, string> = {};
    const sent: { status?: number; body?: unknown } = {};
    const res = {
      headersSent: false,
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
      status(code: number) {
        sent.status = code;
        return this;
      },
      json(body: unknown) {
        sent.body = body;
        return this;
      },
    } as unknown as Response;

    errorHandler(error, req, res, vi.fn());
    return { sent, headers, log };
  }

  it("lock timeout → 503 with Retry-After and a typed body", () => {
    const { sent, headers, log } = run(lockTimeout());

    expect(sent.status).toBe(503);
    expect(headers["Retry-After"]).toBe("1");
    expect(sent.body).toEqual({
      error: { code: "RESOURCE_LOCKED", message: "Resource is locked by another operation; retry later" },
    });
    expect(log.error).toHaveBeenCalledOnce();
  });

  it("statement timeout → 504 without Retry-After", () => {
    const { sent, headers } = run(statementTimeout());

    expect(sent.status).toBe(504);
    expect(headers["Retry-After"]).toBeUndefined();
    expect(sent.body).toEqual({ error: { code: "DEPENDENCY_TIMEOUT", message: "Database query timed out" } });
  });

  it("PostgreSQL refusing connections → 503 with Retry-After; lost connection → 503 without", () => {
    const refused = run(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }));
    expect(refused.sent.status).toBe(503);
    expect(refused.headers["Retry-After"]).toBe("1");
    expect(refused.sent.body).toEqual({
      error: { code: "DEPENDENCY_UNAVAILABLE", message: "Dependency is unavailable; retry later" },
    });

    const lost = run(pgError("57P01", "terminating connection due to administrator command"));
    expect(lost.sent.status).toBe(503);
    expect(lost.headers["Retry-After"]).toBeUndefined();
    expect(lost.sent.body).toEqual({ error: { code: "DEPENDENCY_UNAVAILABLE", message: "Dependency connection lost" } });
  });

  it("an unknown error is still a 500 INTERNAL_ERROR", () => {
    const { sent, headers } = run(pgError("23505", "duplicate key value violates unique constraint"));

    expect(sent.status).toBe(500);
    expect(headers["Retry-After"]).toBeUndefined();
    expect(sent.body).toEqual({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  });
});
