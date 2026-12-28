// `npm start` runs the Electron.app of node_modules, whose name and icon macOS shows in the Dock,
// the menu bar and its own questions (Bluetooth). app.setName() cannot change either, so the bundle itself is renamed.
// Run before every start: reinstalling the dependencies brings the stock bundle back.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import electron from "electron";
import { buildIcns } from "./icon.mjs";
import { usageTexts } from "./usage-texts.mjs";

// electron is the path of .../Electron.app/Contents/MacOS/Electron
const contents = join(electron, "..", "..");
const plist = join(contents, "Info.plist");

const NAME = "Chipper Browser";
for (const [key, text] of Object.entries({ CFBundleName: NAME, CFBundleDisplayName: NAME, ...usageTexts(NAME) })) {
  execFileSync("plutil", ["-replace", key, "-string", text, plist]);
}
buildIcns(join(contents, "Resources", "electron.icns"));
execFileSync("codesign", ["--force", "--deep", "--sign", "-", join(contents, "..")], { stdio: "ignore" });
