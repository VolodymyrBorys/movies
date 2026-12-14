// DTOs of the Movies API (/v1). They mirror the server contract — source of truth:
// src/modules/{auth,movies,reviews}/*.controller.ts and src/models/movies.ts in the repo root.
// Dates are RFC 3339 UTC strings with microseconds: kept as strings (a JS Date drops microseconds).

export type UserRole = 'admin' | 'viewer';

export interface SessionUser {
  id: string;
  email: string;
  role: UserRole;
}

export interface AuthUserResponse {
  data: { user: SessionUser };
}

/** GET /v1/auth/me: `user: null` = nobody is logged in (200 since P13 Q4, was 401). */
export interface MeResponse {
  data: { user: SessionUser | null };
}

/** Same values as the API's MOVIE_STATUSES / DB CHECK movies_status_valid. */
export const MOVIE_STATUSES = ['draft', 'published', 'archived'] as const;
export type MovieStatus = (typeof MOVIE_STATUSES)[number];
export type MovieSort = 'asc' | 'desc';
/** Board column order (`GET /v1/movies?status=&sort=rank`): the manual card order. */
export type MovieListSort = MovieSort | 'rank';

/** One row of GET /v1/movies (`title` added to the API in P13.4). */
export interface MovieListItem {
  id: string;
  title: string;
  status: MovieStatus;
  version: number;
  /** Board read only (`sort=rank`, live board B3): numeric text — compare with compareRank, never as a number. */
  rank?: string;
}

export interface MoviePage {
  data: MovieListItem[];
  hasMore: boolean;
  /** Opaque keyset cursor; pass it back unchanged. */
  nextCursor: string | null;
}

export interface MovieDetails {
  id: string;
  title: string;
  description: string | null;
  release_year: number;
  duration_minutes: number;
  created_at: string;
  status: MovieStatus;
  /** Same value as the ETag. */
  version: number;
}

export interface MovieResponse {
  data: MovieDetails;
}

/**
 * Board move: the card's neighbours in the target column as the client sees it (top → bottom);
 * null = no card on that side. The server computes the rank from their current ranks and answers
 * 409 POSITION_CONFLICT when they no longer fit (reload the column).
 */
export interface BoardPosition {
  aboveId: string | null;
  belowId: string | null;
}

export interface UpdateMovieBody {
  status: MovieStatus;
  position?: BoardPosition;
}

/** PATCH /v1/movies/:id returns only the changed columns (UPDATE ... RETURNING id, status, version). */
export interface MovieStatusUpdate {
  id: string;
  status: MovieStatus;
  version: number;
}

export interface MovieStatusUpdateResponse {
  data: MovieStatusUpdate;
}

export type ReviewJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'superseded';

export interface ReviewJob {
  id: string;
  movieId: string;
  movieVersion: number;
  status: ReviewJobStatus;
  attempts: number;
  /** Non-null only when status is "succeeded". */
  review: string | null;
  model: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ReviewJobResponse {
  data: ReviewJob;
}

/**
 * GET /v1/movies/:id/playback (V1): a short-lived presigned URL on this origin (`/movies-media/…`,
 * proxied to object storage). A bearer credential until it expires: never log or store it.
 */
export interface Playback {
  url: string;
  /** Server clock; the client counts from `expiresInSeconds` instead (its own clock may be off). */
  expiresAt: string;
  expiresInSeconds: number;
  contentType: string;
}

export interface PlaybackResponse {
  data: Playback;
}

/** GET /v1/movies/:id/progress (V1.6): the signed-in user's saved position, or null. */
export interface WatchProgress {
  positionSeconds: number;
  durationSeconds: number;
  updatedAt: string;
}

export interface WatchProgressResponse {
  data: WatchProgress | null;
}

/** PUT /v1/movies/:id/progress body: a heartbeat; `seq` grows within one `sessionId`. */
export interface ProgressUpdate {
  positionSeconds: number;
  durationSeconds: number;
  sessionId: string;
  seq: number;
}

/** V2 uploads (admin): mirrors src/modules/media/upload.service.ts (UploadView). */
export const UPLOAD_CONTENT_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'] as const;
export type UploadContentType = (typeof UPLOAD_CONTENT_TYPES)[number];
/** Mirrors MAX_UPLOAD_BYTES (2 GiB, decision V2-e). */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export type UploadStatus = 'uploading' | 'uploaded' | 'aborted' | 'failed';

export interface UploadInfo {
  assetId: string;
  movieId: string;
  status: UploadStatus;
  sizeBytes: number;
  contentType: string;
  partSizeBytes: number;
  partCount: number;
}

export interface UploadStatusInfo extends UploadInfo {
  uploadedParts: { partNumber: number; sizeBytes: number }[];
}

export interface PartUrl {
  partNumber: number;
  /** Presigned PUT on this origin (`/movies-media/uploads/…`); a bearer credential for 15 min. */
  url: string;
}

/** Error body of every /v1 error response (src/utils/errors.ts). */
export interface ApiErrorBody {
  error: { code: string; message: string };
}

// --- Agent (POST /v1/agent/ask, src/modules/agent/agent-http.ts) ---------------------------

/** Mirrors AGENT_STOP_REASONS; only these four come with 200 (others are errors). */
export type AgentStopReason = 'answered' | 'max_steps' | 'budget' | 'context_exhausted';
export type AgentToolName = 'searchKnowledgeBase' | 'listMovies' | 'getMovie' | 'unknown';
export type AgentToolCallOutcome =
  'ok' | 'unknown_tool' | 'invalid_args' | 'timeout' | 'error' | 'skipped';

/** Server limit (MAX_AGENT_QUESTION_LENGTH). */
export const MAX_AGENT_QUESTION_LENGTH = 2000;

export interface AgentAnswer {
  /** Untrusted model output; null when the run stopped on a limit. Render as text only. */
  answer: string | null;
  stopReason: AgentStopReason;
  model: string;
  steps: number;
  toolCalls: { tool: AgentToolName; outcome: AgentToolCallOutcome }[];
  usage: { inputTokens: number; outputTokens: number };
  durationMs: number;
}

export interface AgentAskResponse {
  data: AgentAnswer;
}
