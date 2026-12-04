import { z } from "zod";

// RAG config (Gemini + Qdrant), separate from env.ts on purpose: env.ts requires PG_*
// at import time, and RAG scripts must not depend on PostgreSQL settings.
// Like env.ts, this module does NOT load `.env`: use `node --env-file-if-exists=.env`.
//
// The section is optional: with none of its variables set, RAG is "not configured"
// (ragConfig === null) and the API still starts; RAG clients then throw
// RagNotConfiguredError on first use. A partially set section fails fast.

const nonEmpty = z.string().min(1);

export const httpUrl = z.string().refine(
  (value) => {
    try {
      const { protocol } = new URL(value);
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  },
  { message: "must be an http:// or https:// URL" },
);

// Variables whose presence means "RAG is meant to be configured".
// QDRANT_TIMEOUT_MS is not one of them: it has a default.
const SECTION_KEYS = [
  "GEMINI_API_KEY",
  "QDRANT_URL",
  "QDRANT_API_KEY",
  "EMBEDDING_PROVIDER",
  "OLLAMA_URL",
] as const;

/** Who computes embeddings (P7.2). Each provider has its own Qdrant collection. */
export const EMBEDDING_PROVIDERS = ["gemini", "ollama"] as const;
export type EmbeddingProviderName = (typeof EMBEDDING_PROVIDERS)[number];

const RagEnvSchema = z.object({
  // Required only for EMBEDDING_PROVIDER=gemini (checked below). Generation is stubbed by
  // default (gemini-stub.ts), so an Ollama-only setup runs without a Gemini key.
  GEMINI_API_KEY: nonEmpty.optional(),
  QDRANT_URL: httpUrl,
  QDRANT_API_KEY: nonEmpty.optional(),
  // Client-side timeout for every Qdrant request (the client's own default is 300 s).
  // Qdrant search is soft-cancelled (see qdrant-search.service.ts), so this is what
  // bounds a stray request after the caller gave up.
  QDRANT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  // Default "ollama" (owner, 2026-12-01): the lab embeds locally; Gemini is opt-in.
  EMBEDDING_PROVIDER: z.enum(EMBEDDING_PROVIDERS).default("ollama"),
  // Local Ollama (P7.2). Keep it on loopback: the Ollama API has no authentication.
  OLLAMA_URL: httpUrl.default("http://127.0.0.1:11434"),
});

export interface RagConfig {
  /** null when GEMINI_API_KEY is unset (allowed with EMBEDDING_PROVIDER=ollama). */
  readonly gemini: {
    readonly apiKey: string;
  } | null;
  readonly qdrant: {
    readonly url: string;
    readonly apiKey: string | undefined;
    readonly timeoutMs: number;
  };
  readonly embedding: {
    readonly provider: EmbeddingProviderName;
  };
  readonly ollama: {
    readonly url: string;
  };
}

export class RagNotConfiguredError extends Error {
  constructor(
    message = "RAG is not configured: set QDRANT_URL and GEMINI_API_KEY (or EMBEDDING_PROVIDER=ollama)",
  ) {
    super(message);
    this.name = "RagNotConfiguredError";
  }
}

/** Returns null when no RAG variable is set; throws when the section is invalid. */
export function loadRagConfig(source: NodeJS.ProcessEnv): RagConfig | null {
  if (SECTION_KEYS.every((key) => source[key] === undefined)) {
    return null;
  }

  const result = RagEnvSchema.safeParse(source);

  if (!result.success) {
    // Variable names and messages only. Never include values: they may be secrets.
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid RAG configuration: ${details}`);
  }

  const env = result.data;

  if (env.EMBEDDING_PROVIDER === "gemini" && env.GEMINI_API_KEY === undefined) {
    throw new Error(
      "Invalid RAG configuration: GEMINI_API_KEY: required when EMBEDDING_PROVIDER=gemini",
    );
  }

  return Object.freeze({
    gemini:
      env.GEMINI_API_KEY === undefined
        ? null
        : Object.freeze({ apiKey: env.GEMINI_API_KEY }),
    qdrant: Object.freeze({
      url: env.QDRANT_URL,
      apiKey: env.QDRANT_API_KEY,
      timeoutMs: env.QDRANT_TIMEOUT_MS,
    }),
    embedding: Object.freeze({ provider: env.EMBEDDING_PROVIDER }),
    ollama: Object.freeze({ url: env.OLLAMA_URL }),
  });
}

export const ragConfig: RagConfig | null = loadRagConfig(process.env);
