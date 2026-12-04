import { z } from "zod";
import { RagNotConfiguredError } from "../../config/rag.ts";
import type { KnowledgeBaseSearchService } from "../rag/knowledge-base-search.service.ts";
import { RagInputError, RagUpstreamError } from "../rag/rag.errors.ts";
import type { MovieService } from "../movies/movies.service.ts";
import { defineTool, ToolError, type AgentTool } from "./tool-registry.ts";

// The agent's tools (P8.2): read-only by decision A5 (owner, 2026-12-03) — a mutating tool
// would need an idempotency key and an explicit confirmation, and there is no auth yet.
// Names and arguments match the P8.0 spike, except listMovies.limit (max 20, see below).
//
// Services are injected, so this module has no side effects on import (no PG/Redis/Qdrant
// connection) and tests pass fakes.

// LAB: hypotheses, not measured with the agent. KB: search p95 42 ms idle, 911 ms while
// documents are ingested (P7.4 contention); embedding cold start is not covered — the
// tool then times out and the model may retry. Movies: a cached list or a PK lookup.
const KB_TIMEOUT_MS = 5_000;
const MOVIES_TIMEOUT_MS = 2_000;

// Context budget per KB call: num_ctx is 8192 tokens for the whole run (P8.1), and the
// API's default context (12 000 chars ≈ 3k tokens) would leave little for two searches.
// LAB: hypothesis until the token budget is sized in P8.3.
const KB_MAX_CHUNKS = 4;
const KB_MAX_CONTEXT_CHARS = 4_000;

/** Long movie descriptions are cut: the model needs the gist, not the whole text. */
const MAX_DESCRIPTION_CHARS = 500;

export interface AgentToolDependencies {
  knowledgeBase: Pick<KnowledgeBaseSearchService, "search">;
  movies: Pick<MovieService, "getMovies" | "getMovieById">;
}

// The list comes from the Redis cache (JSON.parse → untyped) or PostgreSQL: validated here
// instead of trusting the shape. Only the fields the model needs.
const MovieListPageSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      release_year: z.coerce.number(),
      status: z.string(),
      created_at: z.string(),
    }),
  ),
  hasMore: z.boolean(),
});

function toKnowledgeBaseToolError(error: unknown): unknown {
  if (error instanceof RagNotConfiguredError) {
    return new ToolError("not_configured", "Knowledge base is not configured", {
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof RagUpstreamError) {
    return new ToolError(
      "upstream_unavailable",
      error.retryable ? "Knowledge base is temporarily unavailable" : "Knowledge base search failed",
      { retryable: error.retryable, cause: error },
    );
  }
  if (error instanceof RagInputError) {
    return new ToolError("invalid_args", "Query was rejected by the knowledge base", {
      retryable: false,
      cause: error,
    });
  }
  return error;
}

const truncate = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

export function createAgentTools(deps: AgentToolDependencies): AgentTool[] {
  const searchKnowledgeBase = defineTool({
    name: "searchKnowledgeBase",
    description:
      "Search the technical documentation of the Movies service (architecture, messaging, " +
      "caching, tracing, RAG, runbooks). Returns relevant text passages with their sources.",
    schema: z.object({
      query: z.string().trim().min(1).max(500).describe("Search query in natural language"),
    }),
    timeoutMs: KB_TIMEOUT_MS,
    async execute({ query }, { signal }) {
      try {
        const { context, retrievedChunks } = await deps.knowledgeBase.search(
          { query },
          { context: { maxChunks: KB_MAX_CHUNKS, maxContextChars: KB_MAX_CONTEXT_CHARS }, signal },
        );
        return {
          // Source metadata is kept with every passage (CLAUDE.md: preserve sources).
          passages: context.chunks.map((chunk) => ({
            source: chunk.source,
            documentId: chunk.documentId,
            chunkIndex: chunk.chunkIndex,
            score: Math.round(chunk.score * 1000) / 1000,
            content: chunk.content,
          })),
          retrievedChunks,
        };
      } catch (error: unknown) {
        throw toKnowledgeBaseToolError(error);
      }
    },
  });

  const listMovies = defineTool({
    name: "listMovies",
    description:
      "List movies from the catalogue by creation time (newest first by default). " +
      "Returns id, title, release year and status; use getMovie for details.",
    schema: z.object({
      // Max 20 (the API allows 100): every row costs context tokens.
      limit: z.number().int().min(1).max(20).default(10).describe("How many movies (1-20)"),
      sort: z
        .enum(["asc", "desc"])
        .default("desc")
        .describe("By creation time; desc = newest first, asc = oldest first"),
    }),
    timeoutMs: MOVIES_TIMEOUT_MS,
    // LAB: simplified — first page only (no cursor for the model); the service takes no
    // signal, so a timeout stops waiting but not the query.
    async execute({ limit, sort }) {
      const page: unknown = await deps.movies.getMovies({ limit, sort });
      const parsed = MovieListPageSchema.safeParse(page);
      if (!parsed.success) {
        throw new Error("Unexpected movies page shape", { cause: parsed.error });
      }
      return {
        movies: parsed.data.data.map((movie) => ({
          id: movie.id,
          title: movie.title,
          releaseYear: movie.release_year,
          status: movie.status,
          createdAt: movie.created_at,
        })),
        hasMore: parsed.data.hasMore,
      };
    },
  });

  const getMovie = defineTool({
    name: "getMovie",
    description: "Get one movie from the catalogue by its id (UUID).",
    schema: z.object({ id: z.uuid().describe("Movie id (UUID)") }),
    timeoutMs: MOVIES_TIMEOUT_MS,
    async execute({ id }) {
      const movie = await deps.movies.getMovieById(id);
      if (!movie) return { found: false };
      return {
        found: true,
        movie: {
          id: movie.id,
          title: movie.title,
          description:
            movie.description === null ? null : truncate(movie.description, MAX_DESCRIPTION_CHARS),
          releaseYear: movie.release_year,
          durationMinutes: movie.duration_minutes,
          status: movie.status,
          createdAt: movie.created_at,
        },
      };
    },
  });

  return [searchKnowledgeBase, listMovies, getMovie];
}
