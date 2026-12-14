import { describe, expect, it } from "vitest";
import { progressBodySchema } from "./progress-validation.ts";

const VALID = {
  positionSeconds: 272.4,
  durationSeconds: 600,
  sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e",
  seq: 7,
};

describe("progressBodySchema", () => {
  it("accepts a heartbeat, incl. position 0 and position = duration", () => {
    expect(progressBodySchema.parse(VALID)).toEqual(VALID);
    expect(progressBodySchema.safeParse({ ...VALID, positionSeconds: 0 }).success).toBe(true);
    expect(progressBodySchema.safeParse({ ...VALID, positionSeconds: 600 }).success).toBe(true);
  });

  it.each([
    ["negative position", { positionSeconds: -1 }],
    ["position beyond duration", { positionSeconds: 600.5 }],
    ["zero duration", { durationSeconds: 0 }],
    ["duration over a day", { durationSeconds: 86_401 }],
    ["position as a string", { positionSeconds: "12" }],
    ["fractional seq", { seq: 1.5 }],
    ["negative seq", { seq: -1 }],
    ["seq beyond safe integer", { seq: Number.MAX_SAFE_INTEGER + 2 }],
    ["session id not a uuid", { sessionId: "tab-1" }],
  ])("rejects %s", (_case, patch) => {
    expect(progressBodySchema.safeParse({ ...VALID, ...patch }).success).toBe(false);
  });

  it("rejects unknown fields and missing ones", () => {
    expect(progressBodySchema.safeParse({ ...VALID, userId: "someone-else" }).success).toBe(false);
    const { seq: _seq, ...withoutSeq } = VALID;
    expect(progressBodySchema.safeParse(withoutSeq).success).toBe(false);
  });
});
