import type { Request, Response } from "express";
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  hashIdempotentRequest,
  parseIdempotencyKey,
  type IdempotencyContext,
  type IdempotentRequest,
  type StoredResponse,
} from "./idempotency.ts";

/**
 * null when the request has no Idempotency-Key. Throws 400 on a malformed key, before any
 * storage access. Only for routes behind protect(): the key is scoped to the signed-in user.
 */
export function idempotencyFromRequest(
  req: Request,
  res: Response,
  request: IdempotentRequest,
): IdempotencyContext | null {
  const key = parseIdempotencyKey(req.get(IDEMPOTENCY_KEY_HEADER));
  if (key === null) return null;

  const userId = res.locals.authUser?.id;
  if (userId === undefined) {
    // A wiring bug (route without protect()), not a client error.
    throw new Error("Idempotency-Key on a route without an authenticated user");
  }

  return { userId, key, route: request.route, requestHash: hashIdempotentRequest(request) };
}

/** Sends a (fresh or stored) outcome; a replay is marked so clients and logs can tell. */
export function sendStoredResponse(res: Response, response: StoredResponse, replayed: boolean): void {
  res.set(response.headers);
  if (replayed) res.set(IDEMPOTENT_REPLAYED_HEADER, "true");
  res.status(response.statusCode);

  if (response.body === null) {
    res.end();
  } else {
    res.json(response.body);
  }
}
