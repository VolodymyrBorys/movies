import { describe, expect, it, vi } from "vitest";

// The SDK starts only when OTEL_TRACES_EXPORTER is set; make sure it isn't here.
vi.stubEnv("OTEL_TRACES_EXPORTER", "");

const { isUntracedRequest } = await import("./instrumentation.ts");

describe("isUntracedRequest", () => {
  it.each(["/v1/metrics", "/metrics", "/healthz", "/readyz"])("ignores %s", (url) => {
    expect(isUntracedRequest({ url })).toBe(true);
  });

  it("ignores the query string", () => {
    expect(isUntracedRequest({ url: "/readyz?verbose=1" })).toBe(true);
  });

  it.each([
    "/v1/movies",
    "/v1/movies/healthz",
    "/v1/metrics/extra",
    "/healthzz",
    "/",
    "",
  ])("traces %s", (url) => {
    expect(isUntracedRequest({ url })).toBe(false);
  });

  // Express routes these to the probe handlers (caseSensitive/strict off), but the hook
  // matches the exact path: they are traced. Noise only, not a leak — accepted in 6.4.
  it.each(["/healthz/", "/HEALTHZ", "//healthz", "http://probe.local/healthz"])(
    "traces the non-canonical form %s",
    (url) => {
      expect(isUntracedRequest({ url })).toBe(false);
    },
  );

  it("traces a request without url", () => {
    expect(isUntracedRequest({})).toBe(false);
  });
});
