import { describe, expect, it, vi } from "vitest";

vi.mock("../../infrastructure/postgres.ts", () => ({ PG: { writeQuery: vi.fn() } }));

const { boardEventFields, parseBoardEvent } = await import("./board-events.ts");
type BoardEvent = import("./board-events.ts").BoardEvent;

describe("board event fields", () => {
  const upsert: BoardEvent = {
    type: "upsert",
    id: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
    title: "Heat",
    status: "draft",
    rank: "-1797237756.310128",
    version: 4,
  };

  it.each<BoardEvent>([upsert, { type: "removed", id: upsert.id }])("round-trips %o", (event) => {
    expect(parseBoardEvent(boardEventFields(event))).toEqual(event);
  });

  it("keeps the rank as text (no float rounding)", () => {
    const long = { ...upsert, rank: "0.1234567890123456789012345" };
    expect(parseBoardEvent(boardEventFields(long))).toMatchObject({ rank: long.rank });
  });

  it.each([
    ["unknown type", { type: "moved", id: "x" }],
    ["missing id", { type: "removed" }],
    ["upsert without rank", { type: "upsert", id: "x", title: "t", status: "draft", version: "1" }],
    ["non-integer version", { type: "upsert", id: "x", title: "t", status: "draft", rank: "1", version: "1.5" }],
    ["version 0", { type: "upsert", id: "x", title: "t", status: "draft", rank: "1", version: "0" }],
  ])("rejects %s", (_name, fields) => {
    expect(parseBoardEvent(fields as Record<string, string>)).toBeNull();
  });
});
