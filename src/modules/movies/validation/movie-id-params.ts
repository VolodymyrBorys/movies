import { z } from "zod";

// movies.id is a PostgreSQL `uuid`: any 128-bit value in 8-4-4-4-12 hex form, no version or
// variant check. z.uuid() (Zod 4) enforces RFC 9562 version/variant bits and rejected ~87% of
// the seeded ids (md5(...)::uuid, scripts/seed-movies.sql) that the list endpoint itself
// returns (found in P9.5, 2026-12-05). z.guid() accepts what the column accepts; an id that
// does not exist is still a 404. Shared by the HTTP params and the review.requested message.
// Not yet by the agent's getMovie tool (still z.uuid(), same bug): its schema is part of the
// recorded eval fixtures' prompt hash, so changing it needs a live re-record (P8 open item).
export const movieIdSchema = z.guid("Invalid movie id");

// Shared by GET/PATCH/DELETE /movies/:id and POST /movies/:id/review.
export const movieIdParamsSchema = z.object({
  id: movieIdSchema,
});

export type MovieIdParams = z.infer<typeof movieIdParamsSchema>;
