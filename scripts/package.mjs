// Builds the macOS app bundle: `npm run package` -> out/Chipper Browser-darwin-<arch>/.
//
// Only what the app needs at run time goes in (compiled code, the `ui/` pages, production
// dependencies); sources, tests and tool configuration stay out. The bundle is signed ad hoc:
// it runs on this Mac, and a Developer ID signature plus notarization are what a public
// release would need.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flipFuses, getCurrentFuseWire } from "@electron/fuses";
import { packager } from "@electron/packager";
import { fuseConfig, wrongFuses } from "./fuses.mjs";
import { buildIcns } from "./icon.mjs";

const arch = process.arch === "arm64" ? "arm64" : "x64";

const iconDir = mkdtempSync(join(tmpdir(), "chipper-package-"));
const icon = join(iconDir, "icon.icns");
buildIcns(icon);

const paths = await packager({
  icon,
  dir: ".",
  name: "Chipper Browser",
  platform: "darwin",
  arch,
  out: "out",
  overwrite: true,
  prune: true,
  // One archive instead of loose files: the OnlyLoadAppFromAsar and asar-integrity fuses below
  // need it, and the packager records the archive's hash in Info.plist for the integrity check.
  asar: true,
  appBundleId: "com.chipper.browser",
  ignore: [
    /^\/src($|\/)/u,
    /^\/out($|\/)/u,
    /^\/scripts($|\/)/u,
    /^\/e2e($|\/)/u,
    /^\/(docs|assets)($|\/)/u,
    /^\/\.(github|claude|superpowers)($|\/)/u,
    /^\/(README|CLAUDE)\.md$/u,
    /^\/tsconfig[^/]*\.json$/u,
    /^\/(vitest|eslint)\.config\.m[jt]s$/u,
    /^\/\.gitignore$/u,
    /\.test\.js(\.map)?$/u,
  ],
});
rmSync(iconDir, { recursive: true, force: true });

for (const path of paths) {
  const app = join(path, "Chipper Browser.app");
  // Flip the fuses before signing: they change the Electron binary, and the signature covers it.
  await flipFuses(app, fuseConfig());
  const wrong = wrongFuses(await getCurrentFuseWire(app));
  if (wrong.length > 0) {
    throw new Error(`fuses not in the wanted state: ${wrong.join(", ")}`);
  }
  // With the integrity fuse on, a missing hash in Info.plist makes the app refuse to start.
  const plist = join(app, "Contents", "Info.plist");
  if (!execFileSync("plutil", ["-p", plist], { encoding: "utf8" }).includes("ElectronAsarIntegrity")) {
    throw new Error("Info.plist has no ElectronAsarIntegrity entry");
  }
  // Repackaging breaks Electron's own signature. The packager cannot ad-hoc sign (it wants a
  // real identity), so sign here, then check the result: an unsigned or broken bundle does not
  // start on Apple silicon.
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  process.stdout.write(`${app}\n`);
}
