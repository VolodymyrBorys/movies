import { describe, expect, it } from "vitest";
import { movieIdParamsSchema } from "./movie-id-params.ts";
import { parseReviewRequestedMessage } from "../../reviews/review-messages.ts";

// Regression (P9.5, 2026-12-05): z.uuid() rejected seeded ids (md5('movies-seed:' || n)::uuid,
// scripts/seed-movies.sql) with 400, although GET /v1/movies returns them. md5('movies-seed:1')
// is such an id: variant nibble '5' (RFC 9562 needs 8, 9, a or b).
const SEEDED_NON_RFC_ID = "44148eca-883f-718c-555a-f680564996a3";
const RFC_V4_ID = "3f1c2b8e-9d4a-4c7e-8b21-6f0a1d2e3c4b";

describe("movieIdParamsSchema", () => {
  it.each([SEEDED_NON_RFC_ID, RFC_V4_ID, RFC_V4_ID.toUpperCase()])("accepts %s", (id) => {
    expect(movieIdParamsSchema.safeParse({ id }).success).toBe(true);
  });

  it.each([
    "not-a-uuid",
    "",
    "44148eca883f718c555af680564996a3", // no hyphens: PG accepts it, the API contract does not
    "44148eca-883f-718c-555a-f680564996a", // 31 hex digits
    "44148eca-883f-718c-555a-f680564996ag",
    `${RFC_V4_ID}' OR '1'='1`,
  ])("rejects %j", (id) => {
    expect(movieIdParamsSchema.safeParse({ id }).success).toBe(false);
  });
});

describe("review.requested message", () => {
  it("accepts a seeded (non-RFC) movie id, so a job the API created is not dead-lettered", () => {
    const body = Buffer.from(
      JSON.stringify({ schemaVersion: 1, jobId: RFC_V4_ID, movieId: SEEDED_NON_RFC_ID, movieVersion: 1 }),
    );
    expect(parseReviewRequestedMessage(body)).toEqual({
      ok: true,
      message: { schemaVersion: 1, jobId: RFC_V4_ID, movieId: SEEDED_NON_RFC_ID, movieVersion: 1 },
    });
  });
});
