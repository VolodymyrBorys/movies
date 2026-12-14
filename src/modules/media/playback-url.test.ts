import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { MediaConfig } from "../../config/media.ts";
import { createPlaybackUrlSigner } from "./playback-url.ts";

// A real presign (no mocks, no network: signing is local). The signature is re-computed here
// with node:crypto from the SigV4 spec, so the test does not just trust the SDK's own output.

const CONFIG: MediaConfig = Object.freeze({
  publicEndpoint: "http://localhost:4200",
  accessKeyId: "test-reader",
  secretAccessKey: "test-secret-0123456789abcdef",
  bucket: "movies-media",
  sampleKey: "samples/sample-720p.mp4",
  urlTtlSeconds: 900,
  region: "us-east-1",
  uploads: null,
});

const NOW = new Date("2026-12-14T10:20:30.456Z");

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
// RFC 3986 unreserved characters stay; everything else percent-encoded (SigV4 canonical query).
const rfc3986 = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** SigV4 query-string signature of a presigned GET (only `host` signed, UNSIGNED-PAYLOAD). */
function expectedSignature(url: URL, secret: string, region: string): string {
  const params = [...url.searchParams.entries()]
    .filter(([name]) => name !== "X-Amz-Signature")
    .map(([name, value]) => [rfc3986(name), rfc3986(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const canonicalRequest = ["GET", url.pathname, params, `host:${url.host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const amzDate = url.searchParams.get("X-Amz-Date") ?? "";
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request");
  return createHmac("sha256", key).update(stringToSign).digest("hex");
}

describe("createPlaybackUrlSigner", () => {
  it("presigns a path-style GET on the public origin with only `host` signed", async () => {
    const { url } = await createPlaybackUrlSigner(CONFIG).sign(CONFIG.sampleKey, NOW);
    const parsed = new URL(url);

    expect(parsed.origin).toBe("http://localhost:4200");
    expect(parsed.pathname).toBe("/movies-media/samples/sample-720p.mp4");
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-Credential")).toBe("test-reader/20261214/us-east-1/s3/aws4_request");
    expect(parsed.searchParams.get("X-Amz-Date")).toBe("20261214T102030Z");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("900");
    // Any other signed header (e.g. x-amz-checksum-mode) would make every browser request 403.
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect([...parsed.searchParams.keys()].some((k) => k.toLowerCase().includes("checksum"))).toBe(false);
  });

  it("produces the SigV4 signature computed independently from the spec", async () => {
    const { url } = await createPlaybackUrlSigner(CONFIG).sign(CONFIG.sampleKey, NOW);
    const parsed = new URL(url);

    expect(parsed.searchParams.get("X-Amz-Signature")).toBe(
      expectedSignature(parsed, CONFIG.secretAccessKey, CONFIG.region),
    );
  });

  it("is deterministic for the same input and changes with the secret, key and time", async () => {
    const sig = async (config: MediaConfig, key: string, now: Date) =>
      new URL((await createPlaybackUrlSigner(config).sign(key, now)).url).searchParams.get("X-Amz-Signature");

    const base = await sig(CONFIG, CONFIG.sampleKey, NOW);
    expect(await sig(CONFIG, CONFIG.sampleKey, NOW)).toBe(base);
    expect(await sig({ ...CONFIG, secretAccessKey: "another-secret-0123456789" }, CONFIG.sampleKey, NOW)).not.toBe(base);
    expect(await sig(CONFIG, "samples/other.mp4", NOW)).not.toBe(base);
    expect(await sig(CONFIG, CONFIG.sampleKey, new Date(NOW.getTime() + 1000))).not.toBe(base);
  });

  it("never puts the secret into the URL", async () => {
    const { url } = await createPlaybackUrlSigner(CONFIG).sign(CONFIG.sampleKey, NOW);

    expect(url).not.toContain(CONFIG.secretAccessKey);
  });

  it("reports expiry from the whole-second signing time", async () => {
    const result = await createPlaybackUrlSigner({ ...CONFIG, urlTtlSeconds: 30 }).sign(CONFIG.sampleKey, NOW);

    expect(result.expiresAt).toBe("2026-12-14T10:21:00.000Z");
    expect(result.expiresInSeconds).toBe(30);
    expect(new URL(result.url).searchParams.get("X-Amz-Expires")).toBe("30");
  });

  it("signs for the configured https origin (kind: Envoy)", async () => {
    const { url } = await createPlaybackUrlSigner({ ...CONFIG, publicEndpoint: "https://127.0.0.1:8443" }).sign(
      CONFIG.sampleKey,
      NOW,
    );
    const parsed = new URL(url);

    expect(parsed.origin).toBe("https://127.0.0.1:8443");
    expect(parsed.searchParams.get("X-Amz-Signature")).toBe(
      expectedSignature(parsed, CONFIG.secretAccessKey, CONFIG.region),
    );
  });
});
