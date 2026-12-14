import { describe, expect, it } from "vitest";
import { getMoviesQuerySchema } from "./get-movies.ts";
import { updateMovieBodySchema } from "./update-movie.ts";

const A = "0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9";
const B = "1a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9";

describe("GET /v1/movies query: board column", () => {
  it("accepts sort=rank with a status", () => {
    expect(getMoviesQuerySchema.parse({ sort: "rank", status: "archived" })).toEqual({
      limit: 20,
      sort: "rank",
      status: "archived",
    });
  });

  it("requires status with sort=rank", () => {
    const result = getMoviesQuerySchema.safeParse({ sort: "rank" });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["status"]);
  });

  it.each([{ status: "draft" }, { status: "draft", sort: "asc" }])(
    "rejects a status filter without sort=rank: %o",
    (query) => {
      expect(getMoviesQuerySchema.safeParse(query).success).toBe(false);
    },
  );

  it("rejects a status outside the enum", () => {
    expect(getMoviesQuerySchema.safeParse({ sort: "rank", status: "deleted" }).success).toBe(false);
  });

  it("keeps the list query unchanged", () => {
    expect(getMoviesQuerySchema.parse({})).toEqual({ limit: 20, sort: "desc" });
  });
});

describe("PATCH /v1/movies/:id body: position", () => {
  it("accepts a status without a position (status editor)", () => {
    expect(updateMovieBodySchema.parse({ status: "draft" })).toEqual({ status: "draft" });
  });

  it("lower-cases neighbour ids", () => {
    const body = updateMovieBodySchema.parse({
      status: "draft",
      position: { aboveId: A.toUpperCase(), belowId: null },
    });
    expect(body.position).toEqual({ aboveId: A, belowId: null });
  });

  it.each([
    ["the same neighbour twice (case-insensitive)", { aboveId: A, belowId: A.toUpperCase() }],
    ["a missing key", { aboveId: A }],
    ["an extra key", { aboveId: A, belowId: B, rank: "1.5" }],
    ["a non-uuid", { aboveId: "x", belowId: null }],
  ])("rejects %s", (_name, position) => {
    expect(updateMovieBodySchema.safeParse({ status: "draft", position }).success).toBe(false);
  });

  it("accepts both edges null (empty column)", () => {
    expect(
      updateMovieBodySchema.parse({ status: "published", position: { aboveId: null, belowId: null } }),
    ).toEqual({ status: "published", position: { aboveId: null, belowId: null } });
  });

  it("rejects a client-sent rank", () => {
    expect(updateMovieBodySchema.safeParse({ status: "draft", rank: "1.5" }).success).toBe(false);
  });
});
