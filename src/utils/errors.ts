import type { ErrorRequestHandler } from "express";

import type { Request, Response, NextFunction, RequestHandler } from "express";

export const asyncHandler =
  (fn: RequestHandler): RequestHandler =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

export const ErrorCode = {
  VALIDATION_FAILED: "VALIDATION_FAILED",
  RESOURCE_NOT_FOUND: "RESOURCE_NOT_FOUND",
  CONFLICT: "CONFLICT",
  DEPENDENCY_UNAVAILABLE: "DEPENDENCY_UNAVAILABLE",
  DEPENDENCY_TIMEOUT: "DEPENDENCY_TIMEOUT",
  DEADLINE_EXCEEDED: "DEADLINE_EXCEEDED",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  OPERATION_TIMEOUT: "OPERATION_TIMEOUT",
  OPERATION_ABORTED: "OPERATION_ABORTED",
  RESOURCE_LOCKED: "RESOURCE_LOCKED",
} as const;

export type AppErrorOptions = {
  code: string;
  statusCode: number;
  isOperational?: boolean;
  retryable?: boolean;
  expose?: boolean;
  cause?: unknown;
};

export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly isOperational: boolean;
  readonly retryable: boolean;
  readonly expose: boolean;

  constructor(message: string, options: AppErrorOptions) {
    super(message, { cause: options.cause });

    this.name = "AppError";
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.isOperational = options.isOperational ?? true;
    this.retryable = options.retryable ?? false;

    this.expose = options.expose ?? options.statusCode < 500;
  }
}

/* custom error */

export function badRequest(cause?: unknown): AppError {
  return new AppError("Invalid request", {
    code: "BAD_REQUEST",
    statusCode: 400,
    cause,
  });
}

export function notFound(message = "Resource not found"): AppError {
  return new AppError(message, {
    code: "RESOURCE_NOT_FOUND",
    statusCode: 404,
  });
}

export function conflict(): AppError {
  return new AppError("Resource conflict", {
    code: "RESOURCE_CONFLICT",
    statusCode: 409,
  });
}

export function internalError(cause?: unknown): AppError {
  return new AppError("Internal server error", {
    code: "INTERNAL_ERROR",
    statusCode: 500,
    cause,
    expose: false,
  });
}

/* database errors (P3.5) */

export const DB_RETRY_AFTER_SECONDS = 1;

// pg-pool raises these as plain Errors without a SQLSTATE, so they are matched by message.
// Pinned against the installed pg-pool by errors.test.ts: an upgrade that rewords them fails
// a test instead of silently turning back into 500.
export const POOL_TIMEOUT_MESSAGES: ReadonlySet<string> = new Set([
  // pool full: no client became free within connectionTimeoutMillis
  "timeout exceeded when trying to connect",
  // a new connection did not finish within connectionTimeoutMillis
  "Connection terminated due to connection timeout",
]);

/**
 * Maps PostgreSQL / pool failures that are not bugs to typed errors; null = not one of them.
 * All three are still 5xx (server-side condition, counted in the error budget), but
 * distinguishable from INTERNAL_ERROR in responses, metrics and logs.
 */
export function fromDatabaseError(error: unknown): AppError | null {
  if (!(error instanceof Error)) return null;

  const code =
    "code" in error && typeof error.code === "string" ? error.code : undefined;

  // lock_not_available: lock_timeout (or NOWAIT) fired; the transaction was rolled back,
  // nothing was written — safe to retry.
  if (code === "55P03") {
    return new AppError("Resource is locked by another operation; retry later", {
      code: ErrorCode.RESOURCE_LOCKED,
      statusCode: 503,
      retryable: true,
      expose: true,
      cause: error,
    });
  }

  // query_canceled is also raised by pg_cancel_backend(); only statement_timeout maps here.
  // Not marked retryable: the same query is likely to time out again.
  if (code === "57014" && error.message.includes("statement timeout")) {
    return new AppError("Database query timed out", {
      code: ErrorCode.DEPENDENCY_TIMEOUT,
      statusCode: 504,
      expose: true,
      cause: error,
    });
  }

  if (code === undefined && POOL_TIMEOUT_MESSAGES.has(error.message)) {
    return new AppError("Database is busy; retry later", {
      code: ErrorCode.DEPENDENCY_UNAVAILABLE,
      statusCode: 503,
      retryable: true,
      expose: true,
      cause: error,
    });
  }

  return null;
}

/* error handler */

type BodyParserError = Error & {
  type?: string;
};

function isMalformedJson(error: unknown): error is BodyParserError {
  return (
    error instanceof SyntaxError &&
    "type" in error &&
    error.type === "entity.parse.failed"
  );
}

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  req,
  res,
  _next,
) => {
  if (res.headersSent) {
    req.log.error({ err: error }, "Error after response headers sent");
    return _next(error);
  }

  if (isMalformedJson(error)) {
    res.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "Request body contains invalid JSON",
      },
    });
    return;
  }

  if (error instanceof AppError) {
    if (error.statusCode >= 500) {
      req.log.error({ err: error, code: error.code }, error.message);
    } else {
      req.log.warn({ err: error, code: error.code }, error.message);
    }

    res.status(error.statusCode).json({
      error: {
        code: error.code,
        message: error.expose ? error.message : "Internal server error",
      },
    });
    return;
  }

  const databaseError = fromDatabaseError(error);
  if (databaseError !== null) {
    req.log.error({ err: databaseError, code: databaseError.code }, databaseError.message);

    if (databaseError.retryable) {
      res.setHeader("Retry-After", String(DB_RETRY_AFTER_SECONDS));
    }
    res.status(databaseError.statusCode).json({
      error: { code: databaseError.code, message: databaseError.message },
    });
    return;
  }

  req.log.error({ err: error }, "Unhandled application error");

  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "Internal server error",
    },
  });
};
