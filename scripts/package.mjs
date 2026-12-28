// Builds the apps for the system it runs on: `npm run package` -> out/Chipper Browser-<platform>-<arch>/
// and, on macOS only, out/Chipper Agent Browser-darwin-<arch>/. Which one an app is, is decided here for
// good: by the entry point written in its archive. Neither holds the entry point of the other.
//
// Also decided here for good, and read from no variable afterwards: the version (CHIPPER_VERSION, else
// package.json's) and where updates come from (package.json's `update`; `e2e/update.mjs` packages its
// own copies with CHIPPER_UPDATE_SOURCE, in CHIPPER_OUT). Chipper Agent Browser gets no updates.
//
// Only what the app needs at run time goes in (compiled code, the `ui/` pages, production
// dependencies); sources, tests and tool configuration stay out. The macOS bundle is signed ad hoc:
// it runs on this Mac, and a Developer ID signature plus notarization are what a public
// release would need.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flipFuses, getCurrentFuseWire } from "@electron/fuses";
import { packager } from "@electron/packager";
import { fuseConfig, wrongFuses } from "./fuses.mjs";
import { buildIcns } from "./icon.mjs";
import { buildHelper, checkHelper } from "./passkey-helper.mjs";
import { usageTexts } from "./usage-texts.mjs";

const { platform } = process;
const isMac = platform === "darwin";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const out = process.env.CHIPPER_OUT ?? "out";
const own = JSON.parse(readFileSync("package.json", "utf8"));
const version = process.env.CHIPPER_VERSION ?? own.version;
const update = process.env.CHIPPER_UPDATE_SOURCE === undefined ? own.update : JSON.parse(process.env.CHIPPER_UPDATE_SOURCE);

const COMMON = [
  /^\/src($|\/)/u,
  /^\/out($|\/)/u,
  /^\/scripts($|\/)/u,
  /^\/styles($|\/)/u,
  /^\/e2e($|\/)/u,
  /^\/passkey-helper($|\/)/u,
  /^\/(docs|assets)($|\/)/u,
  /^\/\.(github|claude|superpowers)($|\/)/u,
  /^\/(README|CLAUDE)\.md$/u,
  /^\/tsconfig[^/]*\.json$/u,
  /^\/(vitest|eslint)\.config\.m[jt]s$/u,
  /^\/\.gitignore$/u,
  /\.test\.js(\.map)?$/u,
];

const APPS = [
  {
    name: "Chipper Browser",
    bundleId: "com.chipper.browser",
    icon: "icon-1024.png",
    main: "dist/main/main.js",
    update,
    hasPasskeys: isMac,
    ignore: [/^\/dist\/agent-browser($|\/)/u, /^\/dist\/shared\/preview-/u, /^\/ui\/(?:js\/|css\/)?agent-window\./u],
  },
  {
    name: "Chipper Agent Browser",
    bundleId: "com.chipper.browser.agent",
    icon: "icon-agent-1024.png",
    main: "dist/agent-browser/main.js",
    // No model runs in it: of the dependencies, only what checks the arguments and reads addresses.
    ignore: [
      /^\/dist\/main\/main\.js/u,
      /^\/dist\/agent($|\/)/u,
      /^\/ui\/(?!js$|css$|(?:js\/|css\/)?agent-window\.)/u,
      /^\/skills\/(?!xhr-request-scrap($|\/))/u,
      /^\/node_modules\/(?!(?:zod|tldts|tldts-core)($|\/))/u,
    ],
  },
];

async function build({ name, bundleId, icon, main, ignore, update: source, hasPasskeys = false }) {
  const iconDir = mkdtempSync(join(tmpdir(), "chipper-package-"));
  const icns = join(iconDir, "icon.icns");
  if (isMac) {
    buildIcns(icns, icon);
  }
  const [path] = await packager({
    icon: isMac ? icns : "assets/icon.ico",
    appVersion: version,
    // Else the systems show what the stock files say: Electron, GitHub.
    appCopyright: name,
    ...(isMac ? { extendInfo: usageTexts(name) } : { win32metadata: { CompanyName: name } }),
    ...(hasPasskeys && { extraResource: buildHelper() }),
    // Linux commands have no space in their name.
    ...(platform === "linux" && { executableName: "chipper-browser" }),
    dir: ".",
    name,
    platform,
    arch,
    out,
    overwrite: true,
    prune: true,
    // One archive instead of loose files: the OnlyLoadAppFromAsar and asar-integrity fuses below
    // need it, and the packager records the archive's hash in Info.plist for the integrity check.
    asar: true,
    appBundleId: bundleId,
    ignore: [...COMMON, ...ignore],
    afterCopy: [
      ({ buildPath }) => {
        const file = join(buildPath, "package.json");
        const { update: _update, ...written } = JSON.parse(readFileSync(file, "utf8"));
        const isOther = written.main !== main;
        writeFileSync(file, JSON.stringify({ ...written, version, main, ...(isOther && { productName: name }), ...(source !== undefined && { update: source }) }, null, 2));
      },
    ],
  });
  rmSync(iconDir, { recursive: true, force: true });
  const app = join(path, isMac ? `${name}.app` : platform === "win32" ? `${name}.exe` : "chipper-browser");
  await seal(app);
  if (hasPasskeys) {
    checkHelper(join(app, "Contents", "Resources", "chipper-passkey"));
  }
}

async function seal(app) {
  // Flip the fuses before signing: they change the Electron binary, and the signature covers it.
  await flipFuses(app, fuseConfig());
  const wrong = wrongFuses(await getCurrentFuseWire(app));
  if (wrong.length > 0) {
    throw new Error(`fuses not in the wanted state: ${wrong.join(", ")}`);
  }
  if (!isMac) {
    process.stdout.write(`${app}\n`);
    return;
  }
  // With the integrity fuse on, a missing hash in Info.plist makes the app refuse to start.
  const plist = join(app, "Contents", "Info.plist");
  if (!execFileSync("plutil", ["-p", plist], { encoding: "utf8" }).includes("ElectronAsarIntegrity")) {
    throw new Error("Info.plist has no ElectronAsarIntegrity entry");
  }
  // What macOS shows of the app: its names, and the reasons it gives when it asks the user.
  const shown = Object.entries(JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }))).filter(([key]) => /^(?:CFBundle(?:Display)?Name|CFBundleExecutable|CFBundleIdentifier|NSHumanReadableCopyright|NS\w+UsageDescription)$/u.test(key));
  const stock = shown.filter(([, text]) => /electron|github|this app/iu.test(text));
  if (stock.length > 0) {
    throw new Error(`Info.plist still speaks of the stock app: ${JSON.stringify(stock)}`);
  }
  // Repackaging breaks Electron's own signature. The packager cannot ad-hoc sign (it wants a
  // real identity), so sign here, then check the result: an unsigned or broken bundle does not
  // start on Apple silicon.
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  process.stdout.write(`${app}\n`);
}

// The other app is for macOS, and no test of the updates needs it.
for (const app of isMac && process.env.CHIPPER_UPDATE_SOURCE === undefined ? APPS : APPS.slice(0, 1)) {
  await build(app);
}
