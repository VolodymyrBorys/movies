import { z } from "zod";

// Media config (phase V1, video playback), an optional section like rag.ts / rabbitmq.ts.
// Like env.ts, this module does NOT load `.env`: use `node --env-file-if-exists=.env`.
//
// No MEDIA_* variable set → mediaConfig === null → GET /v1/movies/:id/playback answers 503
// MEDIA_NOT_CONFIGURED. A partially set or invalid section fails fast at startup.
//
// The API never talks to object storage: it only signs URLs locally (SigV4 presign), so these
// credentials are the identity the browser's requests run as. They must be a read-only user
// (scripts/media/setup-minio.sh: s3:GetObject on the bucket only), never the MinIO root.

const SECTION_KEYS = [
  "MEDIA_PUBLIC_ENDPOINT",
  "MEDIA_ACCESS_KEY_ID",
  "MEDIA_SECRET_ACCESS_KEY",
  "MEDIA_BUCKET",
  "MEDIA_SAMPLE_KEY",
  "MEDIA_URL_TTL_SECONDS",
  "MEDIA_REGION",
  "MEDIA_S3_ENDPOINT",
  "MEDIA_WRITER_ACCESS_KEY_ID",
  "MEDIA_WRITER_SECRET_ACCESS_KEY",
] as const;

/** V2 uploads: all three or none (uploads off → 503 MEDIA_UPLOAD_NOT_CONFIGURED). */
const UPLOAD_KEYS = [
  "MEDIA_S3_ENDPOINT",
  "MEDIA_WRITER_ACCESS_KEY_ID",
  "MEDIA_WRITER_SECRET_ACCESS_KEY",
] as const;

/**
 * The origin the BROWSER fetches media from (V1-a: the UI origin, proxied to MinIO), not the
 * MinIO address: SigV4 signs the Host header, so it must be the host the request arrives with.
 */
const publicOrigin = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.username === "" &&
        url.password === "" &&
        url.pathname === "/" &&
        url.search === "" &&
        url.hash === "" &&
        !value.endsWith("/")
      );
    } catch {
      return false;
    }
  },
  { message: "must be an http(s) origin without a path, e.g. http://localhost:4200" },
);

const nonEmpty = z.string().min(1, "must not be empty");

const MediaEnvSchema = z.object({
  MEDIA_PUBLIC_ENDPOINT: publicOrigin,
  MEDIA_ACCESS_KEY_ID: nonEmpty,
  MEDIA_SECRET_ACCESS_KEY: z.string().min(16, "must be at least 16 characters"),
  // S3 bucket naming rules (subset): lowercase, digits, dots, hyphens; 3–63 chars.
  MEDIA_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, "must be a valid bucket name")
    .default("movies-media"),
  MEDIA_SAMPLE_KEY: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,1023}$/, "must be an object key of [A-Za-z0-9._/-]")
    .default("samples/sample-720p.mp4"),
  // 30 s is the lower bound for the V1.4 expiry drill; SigV4 presign allows at most 7 days,
  // the lab caps at 1 h (V1-c: short-lived, the player refreshes).
  MEDIA_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(900),
  MEDIA_REGION: nonEmpty.default("us-east-1"),
});

/** Any http(s) URL without credentials/query: where the API itself reaches object storage. */
const internalEndpoint = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.username === "" &&
        url.password === "" &&
        url.search === ""
      );
    } catch {
      return false;
    }
  },
  { message: "must be an http(s) URL without credentials, e.g. http://127.0.0.1:9000" },
);

const MediaUploadEnvSchema = z.object({
  MEDIA_S3_ENDPOINT: internalEndpoint,
  MEDIA_WRITER_ACCESS_KEY_ID: nonEmpty,
  MEDIA_WRITER_SECRET_ACCESS_KEY: z.string().min(16, "must be at least 16 characters"),
});

export interface MediaConfig {
  readonly publicEndpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  /** V1: one shared video for every movie; V3 replaces it with per-movie assets. */
  readonly sampleKey: string;
  readonly urlTtlSeconds: number;
  readonly region: string;
  /** V2: null = uploads off (playback still works). */
  readonly uploads: MediaUploadConfig | null;
}

/**
 * V2 uploads. The writer identity may only write under `uploads/` (scripts/media/
 * writer-policy.json); it signs the part URLs the browser PUTs to and makes the API's own calls
 * (create/list/complete/abort, HEAD). The reader (playback) stays read-only.
 */
export interface MediaUploadConfig {
  /** Where the API reaches object storage itself (not the browser's origin). */
  readonly s3Endpoint: string;
  readonly writerAccessKeyId: string;
  readonly writerSecretAccessKey: string;
}

/** Returns null when no MEDIA_* variable is set; throws when the section is invalid. */
export function loadMediaConfig(source: NodeJS.ProcessEnv): MediaConfig | null {
  if (SECTION_KEYS.every((key) => source[key] === undefined)) {
    return null;
  }

  const result = MediaEnvSchema.safeParse(source);

  if (!result.success) {
    // Variable names and messages only: never values (the secret key is one of them).
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid media configuration: ${details}`);
  }

  const env = result.data;
  const uploads = loadUploadSection(source);
  if (uploads !== null && uploads.writerAccessKeyId === env.MEDIA_ACCESS_KEY_ID) {
    throw new Error(
      "Invalid media configuration: MEDIA_WRITER_ACCESS_KEY_ID: must differ from MEDIA_ACCESS_KEY_ID (reader)",
    );
  }
  return Object.freeze({
    publicEndpoint: env.MEDIA_PUBLIC_ENDPOINT,
    accessKeyId: env.MEDIA_ACCESS_KEY_ID,
    secretAccessKey: env.MEDIA_SECRET_ACCESS_KEY,
    bucket: env.MEDIA_BUCKET,
    sampleKey: env.MEDIA_SAMPLE_KEY,
    urlTtlSeconds: env.MEDIA_URL_TTL_SECONDS,
    region: env.MEDIA_REGION,
    uploads,
  });
}

function loadUploadSection(source: NodeJS.ProcessEnv): MediaUploadConfig | null {
  if (UPLOAD_KEYS.every((key) => source[key] === undefined)) return null;
  const result = MediaUploadEnvSchema.safeParse(source);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid media configuration: ${details}`);
  }
  return Object.freeze({
    s3Endpoint: result.data.MEDIA_S3_ENDPOINT,
    writerAccessKeyId: result.data.MEDIA_WRITER_ACCESS_KEY_ID,
    writerSecretAccessKey: result.data.MEDIA_WRITER_SECRET_ACCESS_KEY,
  });
}

export const mediaConfig: MediaConfig | null = loadMediaConfig(process.env);
