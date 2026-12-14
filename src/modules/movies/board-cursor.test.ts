import { describe, expect, it } from "vitest";
import {
  decodeBoardCursor,
  encodeBoardCursor,
  MAX_BOARD_CURSOR_LENGTH,
} from "./board-cursor.ts";

const ID = "0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9";
const raw = (text: string) => Buffer.from(text, "utf8").toString("base64url");

describe("board cursor", () => {
  it.each(["1", "-1797232821.405123", "1.25", "0", `0.${"1".repeat(200)}`])(
    "round-trips rank %s exactly (no JS number on the way)",
    (rank) => {
      expect(decodeBoardCursor(encodeBoardCursor({ rank, id: ID }))).toEqual({ rank, id: ID });
    },
  );

  it("returns null for no cursor", () => {
    expect(decodeBoardCursor(undefined)).toBeNull();
  });

  it.each([
    ["NaN", `NaN,${ID}`],
    ["Infinity", `Infinity,${ID}`],
    ["exponent", `1e5,${ID}`],
    ["empty rank", `,${ID}`],
    ["trailing dot", `1.,${ID}`],
    ["SQL", `1);DROP TABLE movies;--,${ID}`],
    ["bad uuid", "1,not-a-uuid"],
    ["upper-case uuid", `1,${ID.toUpperCase()}`],
    ["extra part", `1,${ID},x`],
    ["list cursor", `2026-01-01T00:00:00.000000Z,${ID}`],
  ])("rejects %s", (_name, text) => {
    expect(() => decodeBoardCursor(raw(text))).toThrow("Invalid cursor");
  });

  it("rejects a non-canonical encoding (one position → one cache key)", () => {
    expect(() => decodeBoardCursor(`${raw(`1,${ID}`)}=`)).toThrow("Invalid cursor");
  });

  it("rejects a cursor longer than the limit", () => {
    const rank = `0.${"1".repeat(MAX_BOARD_CURSOR_LENGTH)}`;
    expect(() => decodeBoardCursor(raw(`${rank},${ID}`))).toThrow("Invalid cursor");
  });
});
