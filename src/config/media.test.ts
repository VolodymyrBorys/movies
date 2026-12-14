import { describe, expect, it } from "vitest";
import { loadMediaConfig } from "./media.ts";

const REQUIRED = {
  MEDIA_PUBLIC_ENDPOINT: "http://localhost:4200",
  MEDIA_ACCESS_KEY_ID: "movies-media-reader",
  MEDIA_SECRET_ACCESS_KEY: "s3cr3t-0123456789abcdef",
};

describe("loadMediaConfig", () => {
  it("returns null when no MEDIA_* variable is set", () => {
    expect(loadMediaConfig({})).toBeNull();
  });

  it("applies defaults and returns a frozen config", () => {
    const config = loadMediaConfig(REQUIRED);

    expect(config).toEqual({
      publicEndpoint: "http://localhost:4200",
      accessKeyId: "movies-media-reader",
      secretAccessKey: "s3cr3t-0123456789abcdef",
      bucket: "movies-media",
      sampleKey: "samples/sample-720p.mp4",
      urlTtlSeconds: 900,
      region: "us-east-1",
      uploads: null,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("accepts overrides", () => {
    const config = loadMediaConfig({
      ...REQUIRED,
      MEDIA_PUBLIC_ENDPOINT: "https://127.0.0.1:8443",
      MEDIA_BUCKET: "other-bucket",
      MEDIA_SAMPLE_KEY: "a/b.mp4",
      MEDIA_URL_TTL_SECONDS: "30",
      MEDIA_REGION: "eu-central-1",
    });

    expect(config).toMatchObject({
      publicEndpoint: "https://127.0.0.1:8443",
      bucket: "other-bucket",
      sampleKey: "a/b.mp4",
      urlTtlSeconds: 30,
      region: "eu-central-1",
    });
  });

  it("fails fast on a partial section (one variable set)", () => {
    expect(() => loadMediaConfig({ MEDIA_BUCKET: "movies-media" })).toThrow(
      /Invalid media configuration: .*MEDIA_PUBLIC_ENDPOINT/,
    );
  });

  it.each([
    ["path", "http://localhost:4200/media"],
    ["trailing slash", "http://localhost:4200/"],
    ["credentials", "http://u:p@localhost:4200"],
    ["query", "http://localhost:4200?x=1"],
    ["protocol", "ftp://localhost"],
    ["not a URL", "localhost:4200"],
    ["empty", ""],
  ])("rejects MEDIA_PUBLIC_ENDPOINT with a %s", (_case, value) => {
    expect(() => loadMediaConfig({ ...REQUIRED, MEDIA_PUBLIC_ENDPOINT: value })).toThrow(
      /MEDIA_PUBLIC_ENDPOINT/,
    );
  });

  it.each([
    ["MEDIA_URL_TTL_SECONDS", "29"],
    ["MEDIA_URL_TTL_SECONDS", "3601"],
    ["MEDIA_URL_TTL_SECONDS", "1.5"],
    ["MEDIA_BUCKET", "Movies_Media"],
    ["MEDIA_SAMPLE_KEY", "/leading-slash.mp4"],
    ["MEDIA_SAMPLE_KEY", "../x.mp4"],
    ["MEDIA_ACCESS_KEY_ID", ""],
    ["MEDIA_SECRET_ACCESS_KEY", "short"],
    ["MEDIA_REGION", ""],
  ])("rejects %s=%j", (name, value) => {
    expect(() => loadMediaConfig({ ...REQUIRED, [name]: value })).toThrow(new RegExp(name));
  });

  it("never puts the secret into the error", () => {
    const secret = "top-secret-but-short";
    expect(() =>
      loadMediaConfig({ ...REQUIRED, MEDIA_SECRET_ACCESS_KEY: secret, MEDIA_PUBLIC_ENDPOINT: "nope" }),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining(secret) }));
  });

  describe("uploads (V2)", () => {
    const UPLOADS = {
      MEDIA_S3_ENDPOINT: "http://127.0.0.1:9000",
      MEDIA_WRITER_ACCESS_KEY_ID: "movies-media-writer",
      MEDIA_WRITER_SECRET_ACCESS_KEY: "writer-0123456789abcdef",
    };

    it("is null when none of the three upload variables is set", () => {
      expect(loadMediaConfig(REQUIRED)?.uploads).toBeNull();
    });

    it("loads all three", () => {
      expect(loadMediaConfig({ ...REQUIRED, ...UPLOADS })?.uploads).toEqual({
        s3Endpoint: "http://127.0.0.1:9000",
        writerAccessKeyId: "movies-media-writer",
        writerSecretAccessKey: "writer-0123456789abcdef",
      });
    });

    it.each(Object.keys(UPLOADS))("fails fast when only %s is missing", (missing) => {
      const env: Record<string, string> = { ...REQUIRED, ...UPLOADS };
      delete env[missing];
      expect(() => loadMediaConfig(env)).toThrow(new RegExp(missing));
    });

    it("rejects the reader key as the writer (separate identities)", () => {
      expect(() =>
        loadMediaConfig({ ...REQUIRED, ...UPLOADS, MEDIA_WRITER_ACCESS_KEY_ID: REQUIRED.MEDIA_ACCESS_KEY_ID }),
      ).toThrow(/must differ/);
    });

    it("rejects an endpoint with credentials and never echoes the writer secret", () => {
      const secret = "writer-0123456789abcdef";
      expect(() =>
        loadMediaConfig({ ...REQUIRED, ...UPLOADS, MEDIA_S3_ENDPOINT: "http://u:p@127.0.0.1:9000" }),
      ).toThrow(expect.objectContaining({ message: expect.not.stringContaining(secret) }));
    });
  });
});
