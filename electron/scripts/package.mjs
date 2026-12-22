// Builds the macOS app bundle: `npm run package` -> out/Chipper Browser Electron-darwin-<arch>/.
//
// Only what the app needs at run time goes in (compiled code, the `ui/` pages, production
// dependencies); sources, tests and tool configuration stay out. The bundle is signed ad hoc:
// it runs on this Mac, and a Developer ID signature plus notarization are what a public
// release would need.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { packager } from "@electron/packager";

const arch = process.arch === "arm64" ? "arm64" : "x64";

const paths = await packager({
  dir: ".",
  name: "Chipper Browser Electron",
  platform: "darwin",
  arch,
  out: "out",
  overwrite: true,
  prune: true,
  appBundleId: "com.chipper.browser.electron",
  ignore: [
    /^\/src($|\/)/u,
    /^\/out($|\/)/u,
    /^\/scripts($|\/)/u,
    /^\/tsconfig[^/]*\.json$/u,
    /^\/(vitest|eslint)\.config\.m[jt]s$/u,
    /^\/\.gitignore$/u,
    /\.test\.js(\.map)?$/u,
  ],
});

for (const path of paths) {
  const app = join(path, "Chipper Browser Electron.app");
  // Repackaging breaks Electron's own signature. The packager cannot ad-hoc sign (it wants a
  // real identity), so sign here, then check the result: an unsigned or broken bundle does not
  // start on Apple silicon.
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  process.stdout.write(`${app}\n`);
}
