// Keyset cursor of one board column: movies of one status ordered by (rank, id).
//
// rank is an unconstrained numeric: it travels as PostgreSQL's own text (`rank::text`), never
// through a JS number (a double would round long fractional ranks and skip/repeat rows).
// Format (opaque to clients): base64url("<rank>,<uuid>").
//
// Length: a rank gains ~1 digit per 3.3 bisections at one spot. MAX_BOARD_CURSOR_LENGTH (512
// base64url chars ≈ 384 bytes) leaves ~340 rank characters. LAB: simplified — a column whose
// ranks grow past that needs a rebalance (not implemented; metric movies_rank_scale shows it).

export interface BoardCursor {
  /** numeric as text, e.g. "-1797232821.405123", "3", "1.25" */
  rank: string;
  /** lowercase uuid as returned by PostgreSQL */
  id: string;
}

export const MAX_BOARD_CURSOR_LENGTH = 512;

// PostgreSQL's numeric text for finite values: optional minus, digits, optional fraction.
// No exponent, no NaN/Infinity (CHECK movies_rank_finite), so a crafted cursor is a 400, not a
// cast error (500) or a NaN comparison.
const RANK_RE = /^-?\d+(\.\d+)?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeBoardCursor(cursor: BoardCursor): string {
  return Buffer.from(`${cursor.rank},${cursor.id}`, "utf8").toString("base64url");
}

export function decodeBoardCursor(cursor: string | undefined): BoardCursor | null {
  if (cursor === undefined) return null;

  if (cursor.length === 0 || cursor.length > MAX_BOARD_CURSOR_LENGTH) {
    throw new Error("Invalid cursor");
  }

  const decoded = Buffer.from(cursor, "base64url").toString("utf8");

  // One position → exactly one cursor (the cursor is part of the cache key).
  if (Buffer.from(decoded, "utf8").toString("base64url") !== cursor) {
    throw new Error("Invalid cursor");
  }

  const parts = decoded.split(",");
  const [rank, id] = parts;

  if (
    parts.length !== 2 ||
    rank === undefined ||
    id === undefined ||
    !RANK_RE.test(rank) ||
    !UUID_RE.test(id)
  ) {
    throw new Error("Invalid cursor");
  }

  return { rank, id };
}
