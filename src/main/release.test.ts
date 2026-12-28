import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publicKeyOf, releaseFiles, signedManifest } from "../../scripts/release-manifest.mjs";
import { nextVersion } from "../../scripts/version.mjs";
import { parseSource, readRelease, updateFor } from "../shared/update";

describe("the next version", () => {
  it("is package.json's when nothing was released", () => {
    expect(nextVersion([], "1.0.0", [])).toBe("1.0.0");
  });

  it.each([
    [["fix: a"], "1.4.3"],
    [["docs: a", "Merge pull request #4 from o/feat/x"], "1.4.3"],
    [["fix: a", "feat: b"], "1.5.0"],
    [["feat(ui)!: b"], "1.5.0"],
    [["feature work"], "1.4.3"],
  ])("after 1.4.2, %j gives %s", (subjects, expected) => {
    expect(nextVersion(["v1.4.2", "v1.4.0", "v1.10.0-beta", "other"], "1.0.0", subjects)).toBe(expected);
  });

  it("orders tags as numbers", () => {
    expect(nextVersion(["v1.9.0", "v1.10.0"], "1.0.0", [])).toBe("1.10.1");
  });

  it("follows package.json when it was raised by hand", () => {
    expect(nextVersion(["v1.4.2"], "2.0.0", ["feat: b"])).toBe("2.0.0");
  });
});

describe("a release", () => {
  it("is read by the app that knows its key, for each system", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const names = releaseFiles("1.2.0");
    const files = Object.fromEntries(Object.entries(names).map(([target, name]) => [target, { name, data: Buffer.from(target) }]));
    const release = readRelease(signedManifest("1.2.0", files, privateKey), publicKeyOf(privateKey));
    for (const [target, name] of Object.entries(names)) {
      expect(updateFor(release, "1.0.0", target)).toMatchObject({ name, size: target.length });
    }
  });

  it("comes from this repository's releases, checked with a real key", () => {
    const { update } = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { update: unknown };
    const source = parseSource(update);
    expect(source?.feed).toBe("https://github.com/MandaNyAina/Chipper-Browser/releases");
    expect(Buffer.from(source?.publicKey ?? "", "base64")).toHaveLength(44);
  });
});
