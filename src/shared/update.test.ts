import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fileAddress, isNewer, manifestAddress, parseSource, readRelease, restorableTabs, updateFor } from "./update";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const file = { name: "Chipper-Browser-1.2.0-mac-arm64.zip", size: 10, sha256: "a".repeat(64) };
const release = { version: "1.2.0", files: { "darwin-arm64": file } };

function manifest(content: unknown, key = keys.privateKey): string {
  const payload = Buffer.from(JSON.stringify(content));
  return JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, key).toString("base64") });
}

describe("isNewer", () => {
  it.each([["1.0.1", "1.0.0"], ["1.10.0", "1.9.9"], ["2.0.0", "1.99.99"]])("%s comes after %s", (a, b) => {
    expect(isNewer(a, b)).toBe(true);
    expect(isNewer(b, a)).toBe(false);
  });

  it.each([["1.0.0", "1.0.0"], ["v2.0.0", "1.0.0"], ["2.0.0-beta", "1.0.0"], ["", "1.0.0"], ["2.0.0", "dev"]])("%s does not come after %s", (a, b) => {
    expect(isNewer(a, b)).toBe(false);
  });
});

describe("readRelease", () => {
  it("reads what our key signed", () => {
    expect(readRelease(manifest(release), publicKey)).toEqual(release);
  });

  it("refuses another key, a changed payload, and a key that is none", () => {
    expect(() => readRelease(manifest(release, generateKeyPairSync("ed25519").privateKey), publicKey)).toThrow("not signed");
    const changed = { ...(JSON.parse(manifest(release)) as object), payload: Buffer.from(JSON.stringify({ ...release, version: "9.0.0" })).toString("base64") };
    expect(() => readRelease(JSON.stringify(changed), publicKey)).toThrow("not signed");
    expect(() => readRelease(manifest(release), "")).toThrow("not signed");
  });

  it.each(["", "[]", "{}", "null", "<html>"])("refuses %j", (text) => {
    expect(() => readRelease(text, publicKey)).toThrow("not valid");
  });

  it.each([
    { ...release, version: "latest" },
    { version: "1.2.0" },
    { ...release, files: { "darwin-arm64": { ...file, name: "../../evil.zip" } } },
    { ...release, files: { "darwin-arm64": { ...file, name: "a/b.zip" } } },
    { ...release, files: { "darwin-arm64": { ...file, size: -1 } } },
    { ...release, files: { "darwin-arm64": { ...file, size: 1e12 } } },
    { ...release, files: { "darwin-arm64": { ...file, sha256: "short" } } },
  ])("refuses a signed description that makes no sense (%#)", (content) => {
    expect(() => readRelease(manifest(content), publicKey)).toThrow("not valid");
  });
});

describe("updateFor", () => {
  it("gives the file of this computer", () => {
    expect(updateFor(release, "1.1.9", "darwin-arm64")).toEqual(file);
  });

  it("gives nothing for the same version, an older one, or another computer", () => {
    expect(updateFor(release, "1.2.0", "darwin-arm64")).toBeNull();
    expect(updateFor(release, "1.3.0", "darwin-arm64")).toBeNull();
    expect(updateFor(release, "1.0.0", "darwin-x64")).toBeNull();
    expect(updateFor(release, "1.0.0", "constructor")).toBeNull();
  });
});

describe("addresses", () => {
  it("are those of GitHub releases", () => {
    const feed = "https://github.com/o/r/releases";
    expect(manifestAddress(feed)).toBe(`${feed}/latest/download/latest.json`);
    expect(fileAddress(feed, "1.2.0", "a.zip")).toBe(`${feed}/download/v1.2.0/a.zip`);
  });

  it("a source is complete or none", () => {
    expect(parseSource({ feed: "https://a.example/r", publicKey: "k" })).toEqual({ feed: "https://a.example/r", publicKey: "k" });
    for (const raw of [undefined, null, {}, { feed: "https://a.example/r" }, { feed: "file:///x", publicKey: "k" }]) {
      expect(parseSource(raw)).toBeNull();
    }
  });
});

describe("restorableTabs", () => {
  it("keeps web pages only", () => {
    expect(restorableTabs(["https://a.example/", "http://b.example/", "file:///etc/passwd", "chipper://settings/", "javascript:alert(1)", 3, "x"])).toEqual(["https://a.example/", "http://b.example/"]);
    expect(restorableTabs({})).toEqual([]);
    expect(restorableTabs(Array.from({ length: 300 }, () => "https://a.example/"))).toHaveLength(100);
  });
});
