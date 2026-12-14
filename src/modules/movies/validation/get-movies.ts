import { z } from "zod";
import { MOVIE_STATUSES } from "../../../models/movies.ts";
import { MAX_BOARD_CURSOR_LENGTH } from "../board-cursor.ts";

export const getMoviesQuerySchema = z
  .object({
    limit: z
      .string()
      .regex(/^\d+$/, "limit must be an integer")
      .transform(Number)
      .pipe(z.number().int().min(1).max(100))
      .optional()
      .transform((value) => value ?? 20),

    // Opaque keyset cursor; its content is decoded and validated in the service (the list
    // cursor is shorter, see cursor.ts; a board cursor carries a numeric rank, board-cursor.ts).
    cursor: z.string().min(1).max(MAX_BOARD_CURSOR_LENGTH).optional(),

    // asc/desc: the whole list by created_at. rank: one board column (requires status) in the
    // manual board order (movies.rank, index movies_status_rank_id_idx).
    sort: z.enum(["asc", "desc", "rank"]).optional().default("desc"),

    status: z.enum(MOVIE_STATUSES).optional(),
  })
  .superRefine((query, ctx) => {
    if (query.sort === "rank" && query.status === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message: "status is required with sort=rank (ranks are per status column)",
      });
    }
    // Only the board filters by status: (status, created_at) has no index, and a rare status
    // would walk the whole created_at index.
    if (query.sort !== "rank" && query.status !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message: "status is supported only with sort=rank",
      });
    }
  });

export type GetMoviesQuery = z.infer<typeof getMoviesQuerySchema>;
