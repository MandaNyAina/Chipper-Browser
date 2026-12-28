// `npm start` runs the Electron.app of node_modules, whose name and icon macOS shows in the Dock
// and the menu bar. app.setName() cannot change either, so the bundle itself is renamed.
// Run before every start: reinstalling the dependencies brings the stock bundle back.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import electron from "electron";
import { buildIcns } from "./icon.mjs";

// electron is the path of .../Electron.app/Contents/MacOS/Electron
const contents = join(electron, "..", "..");
const plist = join(contents, "Info.plist");

for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
  execFileSync("plutil", ["-replace", key, "-string", "Chipper Browser", plist]);
}
buildIcns(join(contents, "Resources", "electron.icns"));
execFileSync("codesign", ["--force", "--deep", "--sign", "-", join(contents, "..")], { stdio: "ignore" });
