// A real update, on the system it runs on: two copies of the browser are packaged, 0.0.1 and 0.0.2, with
// a key and a local server of this test; 0.0.1 is installed, its button is clicked, and it must come back
// as 0.0.2 with its tabs. First, an altered file must be refused. One line per check, exit code 1 when
// one fails. Needs `npm run build` before it.
//
// It never opens the user's profile: a home folder of its own (macOS, Linux). Windows installs for the
// user who runs it and takes no other profile, so there it only runs in CI.

import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { extractFile } from "@electron/asar";
import { publicKeyOf, releaseFiles, signedManifest } from "../scripts/release-manifest.mjs";
import { App, sleep, until } from "./app.mjs";

const { platform } = process;
if (platform === "win32" && process.env.CI === undefined) {
  throw new Error("this check installs Chipper for you: it only runs in CI on Windows");
}
const OLD = "0.0.1";
const NEW = "0.0.2";
const target = `${platform}-${process.arch}`;
const root = join(import.meta.dirname, "..");
const run = promisify(execFile);
const work = realpathSync(mkdtempSync(join(platform === "win32" ? tmpdir() : "/tmp", "chu-")));
const home = join(work, "home");

let failures = 0;
function check(name, passed, detail) {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail));
}

const { privateKey } = generateKeyPairSync("ed25519");
let release = null;
let isAltered = true;
const asked = [];
const server = createServer((request, response) => {
  asked.push(request.url);
  if (request.url === "/r/latest/download/latest.json" && release !== null) {
    response.end(release.manifest);
  } else if (request.url === `/r/download/v${NEW}/${releaseFiles(NEW)[target]}` && release !== null) {
    const data = Buffer.from(release.data);
    data[data.length >> 1] ^= isAltered ? 1 : 0;
    response.setHeader("content-length", data.length);
    response.end(data);
  } else if (request.url.startsWith("/page")) {
    response.setHeader("content-type", "text/html");
    response.end("<!DOCTYPE html><title>A page to keep</title>");
  } else {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const site = `http://127.0.0.1:${server.address().port}`;

/** Packages one version, and gives the file users would download. */
async function make(version) {
  const out = join(work, version);
  const env = { ...process.env, CHIPPER_VERSION: version, CHIPPER_OUT: out, CHIPPER_UPDATE_SOURCE: JSON.stringify({ feed: `${site}/r`, publicKey: publicKeyOf(privateKey) }) };
  for (const script of ["package.mjs", "installers.mjs"]) {
    await run(process.execPath, [join(root, "scripts", script)], { cwd: root, env, maxBuffer: 1 << 26 });
  }
  return join(out, "release", releaseFiles(version)[target]);
}

/** Installs as a user does. `version` reads what is installed; `profile` is where it keeps its data. */
function install(file) {
  if (platform === "darwin") {
    // The folder most users have it in, where macOS watches apps more closely. CI only: it may hold the user's own.
    const folder = process.env.CI === undefined ? join(work, "Applications") : "/Applications";
    mkdirSync(folder, { recursive: true });
    execFileSync("ditto", ["-x", "-k", file, folder]);
    const bundle = join(folder, "Chipper Browser.app");
    return {
      command: join(bundle, "Contents", "MacOS", "Chipper Browser"),
      archive: () => join(bundle, "Contents", "Resources", "app.asar"),
      profile: join(home, "Library", "Application Support", "Chipper"),
    };
  }
  if (platform === "linux") {
    const image = join(work, "Chipper Browser.AppImage");
    copyFileSync(file, image);
    chmodSync(image, 0o755);
    return {
      command: image,
      archive: () => {
        const folder = mkdtempSync(join(work, "read-"));
        execFileSync(image, ["--appimage-extract", "resources/app.asar"], { cwd: folder, stdio: "ignore" });
        return join(folder, "squashfs-root", "resources", "app.asar");
      },
      profile: join(home, ".config", "Chipper"),
    };
  }
  execFileSync(file, ["/S"]);
  const folder = join(process.env.LOCALAPPDATA, "Programs", "chipper-browser");
  return {
    command: join(folder, "Chipper Browser.exe"),
    archive: () => join(folder, "resources", "app.asar"),
    profile: join(process.env.APPDATA, "Chipper"),
  };
}

/** The version in the installed archive, or `null` while it is being replaced. */
function installedVersion({ archive }) {
  try {
    // The library remembers the header of an archive by its path: another copy is read each time.
    const copy = join(mkdtempSync(join(work, "asar-")), "app.asar");
    copyFileSync(archive(), copy);
    return JSON.parse(extractFile(copy, "package.json").toString()).version;
  } catch {
    return null;
  }
}

/** What Windows was doing when the new version did not come: nothing of an installer shows otherwise. */
function describeWindows() {
  const script = [
    "Get-CimInstance Win32_Process | ? { $_.Name -match 'Chipper|uninstall|setup' } | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | Format-List",
    "Get-ChildItem \"$env:LOCALAPPDATA\\Programs\\chipper-browser\",\"$env:LOCALAPPDATA\\Programs\\chipper-browser\\resources\",\"$env:APPDATA\\Chipper\\update*\" -ErrorAction SilentlyContinue | Select-Object FullName,Length,LastWriteTime | Format-Table -AutoSize -Wrap",
    "Get-WinEvent -FilterHashtable @{LogName='Application';StartTime=(Get-Date).AddMinutes(-5)} -ErrorAction SilentlyContinue | Select-Object -First 10 TimeCreated,ProviderName,Message | Format-List",
  ].join("; ");
  console.log(execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" }));
}

function stopAll(command) {
  try {
    if (platform === "win32") {
      execFileSync("taskkill", ["/F", "/T", "/IM", "Chipper Browser.exe"], { stdio: "ignore" });
    } else {
      // Only what was started from this test's own copy.
      execFileSync("pkill", ["-f", platform === "darwin" ? command : "/tmp/.mount_Chippe"], { stdio: "ignore" });
    }
  } catch {
    // None is left.
  }
}

let app = null;
let installed = null;
try {
  mkdirSync(join(home, "Library", "Application Support"), { recursive: true });
  mkdirSync(join(home, ".config"), { recursive: true });
  const [oldFile, newFile] = await Promise.all([make(OLD), make(NEW)]);
  const data = readFileSync(newFile);
  release = { data, manifest: signedManifest(NEW, { [target]: { name: releaseFiles(NEW)[target], data } }, privateKey) };
  if (platform === "darwin" && process.env.CI !== undefined && existsSync("/Applications/Chipper Browser.app")) {
    throw new Error("Chipper Browser is already installed here");
  }
  installed = install(oldFile);
  check("the old version is installed", installedVersion(installed) === OLD, installedVersion(installed));

  const env = { ...process.env, ...(platform !== "win32" && { HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: join(home, ".config") }) };
  if (platform === "darwin") {
    // As `packaged.mjs`: nothing starts if the home folder is not replaced.
    const electron = createRequire(import.meta.url)("electron");
    const probe = execFileSync(electron, ["-e", 'process.stdout.write(require("os").homedir())'], { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" });
    if (probe !== home) {
      throw new Error("the home folder could not be replaced: the app was not started");
    }
  }
  app = await App.start(installed.command, ["--remote-debugging-port=0", "--use-mock-keychain"], env);
  check("its data is in the folder of this test", existsSync(installed.profile), installed.profile);
  const toolbar = await app.page("chipper://ui/");
  await until("the toolbar", () => toolbar.isReady("#address"));
  const start = await app.page("chipper://home/");
  check("the home page is drawn", (await until("the home page", () => start.text("#hint"))) !== "");
  check("no button before there is an update", !(await toolbar.isReady("#update")));
  await toolbar.fill("#address", `${site}/page`);
  await toolbar.evaluate(`document.getElementById("address-form").requestSubmit()`);
  await app.page(`${site}/page`);

  await until("the button", () => toolbar.isReady("#update"), 40_000);
  check("the button says Update", (await toolbar.text("#update")).trim() === "Update", await toolbar.text("#update"));
  if (process.env.CHIPPER_SHOT !== undefined) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(process.env.CHIPPER_SHOT, Buffer.from((await toolbar.send("Page.captureScreenshot")).data, "base64"));
  }

  await toolbar.click("#update");
  await until("the refusal", async () => (await toolbar.text("#notice")).includes("not the one announced"), 60_000);
  check("an altered file is refused, and the button is back", await until("the button", () => toolbar.isReady("#update")));
  check("the app was not touched", installedVersion(installed) === OLD, installedVersion(installed));

  // Without the ad lists of the last run, pages are refused until they are there: the tabs must wait.
  rmSync(join(installed.profile, "ad-lists.bin"), { force: true });
  isAltered = false;
  const pages = asked.filter((url) => url.startsWith("/page")).length;
  await toolbar.click("#update");
  await until("the new version in place", async () => {
    // Not all the time: on Windows, a file being read cannot be replaced.
    await sleep(5000);
    return installedVersion(installed) === NEW;
  }, 120_000);
  check("the new version took its place", true);
  await until("the tab to be opened again", () => asked.filter((url) => url.startsWith("/page")).length > pages, 90_000);
  check("it started by itself, with the tab that was open", !existsSync(join(installed.profile, "update-tabs.json")));
  await sleep(12_000);
  check("nothing of the update is left", !existsSync(join(installed.profile, "update")));
} catch (error) {
  failures += 1;
  console.log("FAIL", error.message, error.stderr ?? "");
  if (platform === "win32") {
    describeWindows();
  }
} finally {
  await app?.stop().catch(() => undefined);
  if (installed !== null) {
    stopAll(installed.command);
    await sleep(1000);
  }
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
