// Describes and signs a release: `node scripts/release-manifest.mjs <version> <folder>` writes
// <folder>/latest.json, from the three files of the release. The private key (PEM) comes from
// UPDATE_SIGNING_KEY; the result is read back with the public key the app holds, so a wrong key
// stops the release instead of making one that every installed app refuses.

import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Target -> file. The names are what users see on the releases page. */
export const releaseFiles = (version) => ({
  "darwin-arm64": `Chipper-Browser-${version}-mac-arm64.zip`,
  "win32-x64": `Chipper-Browser-${version}-windows-x64-setup.exe`,
  "linux-x64": `Chipper-Browser-${version}-linux-x64.AppImage`,
});

/** `files`: target -> { name, data }. */
export function signedManifest(version, files, privateKey) {
  const described = Object.fromEntries(
    Object.entries(files).map(([target, { name, data }]) => [target, { name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") }]),
  );
  const payload = Buffer.from(JSON.stringify({ version, files: described }));
  return JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, privateKey).toString("base64") });
}

export const publicKeyOf = (privateKey) => createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64");

if (process.argv[1] === import.meta.filename) {
  const [, , version, folder] = process.argv;
  const { update } = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
  const key = createPrivateKey(process.env.UPDATE_SIGNING_KEY ?? "");
  if (publicKeyOf(key) !== update.publicKey) {
    throw new Error("UPDATE_SIGNING_KEY is not the key the app knows");
  }
  const files = Object.fromEntries(Object.entries(releaseFiles(version)).map(([target, name]) => [target, { name, data: readFileSync(join(folder, name)) }]));
  writeFileSync(join(folder, "latest.json"), signedManifest(version, files, key));
}
