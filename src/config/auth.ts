import { z } from "zod";

// Session lifetimes (P12.3), separate from env.ts like rate-limit.ts. Does NOT load `.env`.
//
// Idle: a session unused for this long is rejected (stolen-but-abandoned cookies die soon).
// Absolute: the hard cap since login, regardless of activity (the row's `expires_at`).
// Touch interval: `last_seen_at` is written at most this often per session — without it every
// authenticated request would be one more write on the primary.
// Effective idle timeout is therefore idle − touch interval … idle.
// LAB: defaults are guesses for an admin UI (OWASP suggests short idle timeouts for
// high-value apps); production derives them from the risk of the actions behind the login.

const seconds = z.coerce.number().int().min(1).max(30 * 24 * 3600);

const AuthEnvSchema = z
  .object({
    SESSION_IDLE_TTL_SECONDS: seconds.default(30 * 60),
    SESSION_ABSOLUTE_TTL_SECONDS: seconds.default(12 * 3600),
    SESSION_TOUCH_INTERVAL_SECONDS: seconds.default(60),
  })
  .refine((env) => env.SESSION_TOUCH_INTERVAL_SECONDS < env.SESSION_IDLE_TTL_SECONDS, {
    message: "must be shorter than SESSION_IDLE_TTL_SECONDS",
    path: ["SESSION_TOUCH_INTERVAL_SECONDS"],
  })
  .refine((env) => env.SESSION_IDLE_TTL_SECONDS <= env.SESSION_ABSOLUTE_TTL_SECONDS, {
    message: "must not exceed SESSION_ABSOLUTE_TTL_SECONDS",
    path: ["SESSION_IDLE_TTL_SECONDS"],
  });

export interface SessionConfig {
  readonly idleTtlSeconds: number;
  readonly absoluteTtlSeconds: number;
  readonly touchIntervalSeconds: number;
}

export function loadSessionConfig(source: NodeJS.ProcessEnv): SessionConfig {
  const result = AuthEnvSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid session configuration: ${details}`);
  }

  return Object.freeze({
    idleTtlSeconds: result.data.SESSION_IDLE_TTL_SECONDS,
    absoluteTtlSeconds: result.data.SESSION_ABSOLUTE_TTL_SECONDS,
    touchIntervalSeconds: result.data.SESSION_TOUCH_INTERVAL_SECONDS,
  });
}

export const sessionConfig: SessionConfig = loadSessionConfig(process.env);

// CSRF allow-list (P12.4, threat T9): origins whose pages may send state-changing requests
// with the session cookie. Comma-separated; each entry is normalized to scheme://host[:port]
// the way browsers serialize the `Origin` header (lower-case, default port dropped).
// Defaults: the host API (3000), the Angular dev server (4200, P13), the kind edge (8443).
// LAB: production sets this explicitly to the one public origin.
export const DEFAULT_ALLOWED_ORIGINS =
  "http://localhost:3000,http://127.0.0.1:3000,http://localhost:4200,https://localhost:8443,https://127.0.0.1:8443";

export function loadAllowedOrigins(source: NodeJS.ProcessEnv): ReadonlySet<string> {
  const raw = source.AUTH_ALLOWED_ORIGINS ?? DEFAULT_ALLOWED_ORIGINS;
  const origins = new Set<string>();

  for (const entry of raw.split(",").map((value) => value.trim()).filter((value) => value !== "")) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`Invalid session configuration: AUTH_ALLOWED_ORIGINS: "${entry}" is not a URL`);
    }
    const originOnly = url.pathname === "/" && url.search === "" && url.hash === "" && url.username === "" && !entry.includes("*");
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !originOnly) {
      throw new Error(
        `Invalid session configuration: AUTH_ALLOWED_ORIGINS: "${entry}" must be an origin (scheme://host[:port], no path)`,
      );
    }
    origins.add(url.origin);
  }

  if (origins.size === 0) {
    throw new Error("Invalid session configuration: AUTH_ALLOWED_ORIGINS: at least one origin is required");
  }
  return origins;
}

export const allowedOrigins: ReadonlySet<string> = loadAllowedOrigins(process.env);
