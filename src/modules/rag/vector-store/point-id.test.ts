import { describe, expect, it } from "vitest";
import { POINT_ID_NAMESPACE, pointIdFor, uuidV5 } from "./point-id.ts";

const NAMESPACE_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

describe("uuidV5", () => {
  it("matches the reference implementation (Python uuid.uuid5)", () => {
    // python3 -c "import uuid; print(uuid.uuid5(uuid.NAMESPACE_DNS, 'python.org'))"
    expect(uuidV5("python.org", NAMESPACE_DNS)).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
  });

  it("sets version 5 and the RFC variant", () => {
    const id = uuidV5("anything", POINT_ID_NAMESPACE);
    expect(id[14]).toBe("5");
    expect(["8", "9", "a", "b"]).toContain(id[19]);
  });

  it("rejects a namespace that is not a UUID", () => {
    expect(() => uuidV5("x", "not-a-uuid")).toThrow(/namespace/);
  });
});

describe("pointIdFor", () => {
  const documentId = "0b5d3c3e-7f0e-4c58-9a51-2f7b6f1d9e10";

  it("is deterministic", () => {
    expect(pointIdFor(documentId, 3)).toBe(pointIdFor(documentId, 3));
  });

  it("differs per chunk and per document", () => {
    const ids = new Set([
      pointIdFor(documentId, 0),
      pointIdFor(documentId, 1),
      pointIdFor("1c2a4e5f-0000-4000-8000-000000000000", 0),
    ]);
    expect(ids.size).toBe(3);
  });

  it("is the v5 UUID of `<documentId>:<chunkIndex>` in the service namespace", () => {
    expect(pointIdFor(documentId, 7)).toBe(uuidV5(`${documentId}:7`, POINT_ID_NAMESPACE));
  });

  it.each([-1, 1.5, Number.NaN])("rejects chunkIndex %s", (chunkIndex) => {
    expect(() => pointIdFor(documentId, chunkIndex)).toThrow(/chunkIndex/);
  });
});
