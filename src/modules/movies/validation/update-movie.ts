import { z } from "zod";
import { MOVIE_STATUSES } from "../../../models/movies.ts";
import { movieIdSchema } from "./movie-id-params.ts";

// Board position of the card inside the column of `status`, by its neighbours as the client
// sees them (top → bottom). The server computes the rank from their CURRENT ranks; the client
// never sends a rank. null = no neighbour on that side (top / bottom edge); both null = empty
// column (or "top", when the client doesn't know better).
// Lower-cased: z.guid() accepts upper case, PostgreSQL returns lower case — the "differ" check
// here and "not the moved card itself" in the service compare strings.
const neighbourIdSchema = movieIdSchema.transform((id) => id.toLowerCase()).nullable();

export const boardPositionSchema = z
  .object({
    aboveId: neighbourIdSchema,
    belowId: neighbourIdSchema,
  })
  .strict()
  .refine((position) => position.aboveId === null || position.aboveId !== position.belowId, {
    message: "aboveId and belowId must differ",
  });

export const updateMovieBodySchema = z
  .object({
    // Same enum as the DB CHECK movies_status_valid: an unknown status is a 400 here,
    // not a constraint violation (500) in PostgreSQL.
    status: z.enum(MOVIE_STATUSES),
    position: boardPositionSchema.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: "At least one field must be provided",
  });

export type BoardPosition = z.infer<typeof boardPositionSchema>;
export type UpdateMovieBody = z.infer<typeof updateMovieBodySchema>;
