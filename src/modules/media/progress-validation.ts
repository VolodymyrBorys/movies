import { z } from "zod";

// PUT /v1/movies/:id/progress body (V1.6). The DB CHECKs enforce the same ranges; validating
// here turns a bad heartbeat into a 400 instead of a 500 from a constraint violation.

/** Mirrors playback_progress_duration_range. */
export const MAX_DURATION_SECONDS = 86_400;

export const progressBodySchema = z
  .strictObject({
    positionSeconds: z.number().min(0),
    durationSeconds: z.number().gt(0).max(MAX_DURATION_SECONDS),
    // crypto.randomUUID() in the browser; any 8-4-4-4-12 hex is accepted (column type uuid).
    sessionId: z.guid(),
    seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .refine((body) => body.positionSeconds <= body.durationSeconds, {
    message: "positionSeconds must not exceed durationSeconds",
    path: ["positionSeconds"],
  });

export type ProgressBody = z.infer<typeof progressBodySchema>;
