// Turns the packaged browser of this system into the file users download: `node scripts/installers.mjs`
// after `npm run package`, with the same CHIPPER_VERSION and CHIPPER_OUT. -> <out>/release/<file>

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, Platform } from "electron-builder";
import { releaseFiles } from "./release-manifest.mjs";

const out = resolve(process.env.CHIPPER_OUT ?? "out");
const version = process.env.CHIPPER_VERSION ?? JSON.parse(readFileSync("package.json", "utf8")).version;
const target = `${process.platform}-${process.arch}`;
const name = releaseFiles(version)[target];
if (name === undefined) {
  throw new Error(`no release is made for ${target}`);
}
const packaged = join(out, `Chipper Browser-${target}`);
const release = join(out, "release");
mkdirSync(release, { recursive: true });

if (process.platform === "darwin") {
  execFileSync("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", join(packaged, "Chipper Browser.app"), join(release, name)], { stdio: "inherit" });
} else {
  const isWindows = process.platform === "win32";
  await build({
    prepackaged: packaged,
    targets: (isWindows ? Platform.WINDOWS : Platform.LINUX).createTarget(isWindows ? "nsis" : "AppImage"),
    publish: "never",
    config: {
      appId: "com.chipper.browser",
      productName: "Chipper Browser",
      extraMetadata: { version },
      artifactName: name,
      directories: { output: release },
      publish: null,
      npmRebuild: false,
      // The test of the updates makes two of them: what it checks is not how small they are.
      ...(process.env.CHIPPER_UPDATE_SOURCE !== undefined && { compression: "store" }),
      win: { icon: "assets/icon.ico" },
      // Per user: neither an install nor an update asks for an administrator.
      nsis: { oneClick: true, perMachine: false, differentialPackage: false },
      linux: { icon: "assets/icon-1024.png", category: "Network", executableName: "chipper-browser", syncDesktopName: true },
    },
  });
}
console.log(join(release, name));
