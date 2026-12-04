import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertMovie, resetState, startInfrastructure, stopInfrastructure } from "../../test/integration-db.ts";
import { moviesRepository } from "../movies/movies.repository.ts";
import { createAgentTools } from "./agent-tools.ts";
import { ToolRegistry } from "./tool-registry.ts";

// Integration (P8.3 fix): the movie tools against the real SQL. The P8.2 unit tests fed rows
// shaped by the TypeScript type, while the API list query returns only id/status/version —
// the tool failed in the first live run. Here the rows come from PostgreSQL.

beforeAll(startInfrastructure);
afterAll(stopInfrastructure);
beforeEach(resetState);

const registry = () =>
  new ToolRegistry(
    createAgentTools({
      knowledgeBase: {
        search: async () => {
          throw new Error("not used");
        },
      },
      movies: moviesRepository,
    }),
  );

const result = (content: string) => JSON.parse(content) as { ok: boolean; result: unknown };

describe("agent movie tools on PostgreSQL", () => {
  it("listMovies returns titles, years and RFC 3339 dates in creation order, with hasMore", async () => {
    const ids = [];
    for (const second of [1, 2, 3]) {
      ids.push(await insertMovie({ createdAt: `2026-11-19T10:00:0${second}.123456Z`, status: "published" }));
    }

    const newest = await registry().execute({ name: "listMovies", ok: true, arguments: { limit: 2 } });

    expect(newest.outcome).toBe("ok");
    expect(result(newest.content)).toEqual({
      ok: true,
      result: {
        movies: [
          {
            id: ids[2],
            title: "Test movie",
            releaseYear: 2000,
            status: "published",
            createdAt: "2026-11-19T10:00:03.123456Z",
          },
          {
            id: ids[1],
            title: "Test movie",
            releaseYear: 2000,
            status: "published",
            createdAt: "2026-11-19T10:00:02.123456Z",
          },
        ],
        hasMore: true,
      },
    });

    const oldest = await registry().execute({
      name: "listMovies",
      ok: true,
      arguments: { limit: 5, sort: "asc" },
    });
    const page = result(oldest.content).result as { movies: Array<{ id: string }>; hasMore: boolean };
    expect(page.movies.map((m) => m.id)).toEqual(ids);
    expect(page.hasMore).toBe(false);
  });

  it("getMovie returns the movie by id, found=false for a missing id", async () => {
    const id = await insertMovie({ createdAt: "2026-11-19T10:00:00.000001Z" });

    const found = await registry().execute({ name: "getMovie", ok: true, arguments: { id } });
    const missing = await registry().execute({
      name: "getMovie",
      ok: true,
      arguments: { id: "3f1c2b9e-8d4a-4c1e-9b7f-2a6d5e8c1f04" },
    });

    expect(result(found.content).result).toMatchObject({
      found: true,
      movie: { id, title: "Test movie", releaseYear: 2000, durationMinutes: 100, createdAt: "2026-11-19T10:00:00.000001Z" },
    });
    expect(result(missing.content).result).toEqual({ found: false });
  });
});
