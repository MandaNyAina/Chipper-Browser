import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installerFor, type InstallerDeps } from "./update-installer";

const base = { env: {}, pid: 42, relaunch: () => undefined };

function mac({ version = "1.1.0", id = "com.chipper.browser", broken = false, empty = false } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "chipper-installer-"));
  const bundle = join(parent, "Chipper Browser.app");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(bundle, "Contents", "which"), "old");
  const calls: string[] = [];
  const deps: InstallerDeps = {
    ...base,
    platform: "darwin",
    execPath: join(bundle, "Contents", "MacOS", "Chipper Browser"),
    relaunch: () => void calls.push("relaunch"),
    run: (command, args) => {
      if (command.endsWith("ditto") && !empty) {
        const fresh = join(args[3] ?? "", "Chipper Browser.app", "Contents");
        mkdirSync(fresh, { recursive: true });
        writeFileSync(join(fresh, "which"), "new");
      }
      if (command.endsWith("codesign") && broken) {
        return Promise.reject(new Error("invalid signature"));
      }
      if (command.endsWith("rm")) {
        calls.push(`rm ${args[1]?.startsWith(join(parent, ".chipper-browser-update-")) === true ? "staging" : "OTHER"}`);
      }
      if (command.endsWith("plutil")) {
        const isOld = args.at(-1)?.startsWith(bundle) === true;
        return Promise.resolve(args[1] === "CFBundleIdentifier" ? (isOld ? "com.chipper.browser" : id) : version);
      }
      return Promise.resolve("");
    },
  };
  const installer = installerFor(deps);
  if (installer === null) {
    throw new Error("no installer");
  }
  return { installer, parent, calls, which: () => readFileSync(join(bundle, "Contents", "which"), "utf8") };
}

describe("on macOS", () => {
  it("changes nothing before the app quits, then swaps", async () => {
    const { installer, which, calls } = mac();
    expect(installer.problem()).toBeNull();
    const apply = await installer.prepare("/x/app.zip", "1.1.0");
    expect(which()).toBe("old");
    apply();
    expect(which()).toBe("new");
    expect(calls).toEqual(["relaunch"]);
  });

  it.each([
    ["a broken signature", { broken: true }],
    ["another version", { version: "1.2.0" }],
    ["another app", { id: "com.example.other" }],
    ["no app", { empty: true }],
  ])("refuses %s, and removes what it unpacked", async (_name, options) => {
    const { installer, which, calls } = mac(options);
    await expect(installer.prepare("/x/app.zip", "1.1.0")).rejects.toThrow();
    expect(which()).toBe("old");
    expect(calls).toEqual(["rm staging"]);
  });

  it("puts the old app back when the new one cannot take its place", async () => {
    const { installer, parent, which } = mac();
    const apply = await installer.prepare("/x/app.zip", "1.1.0");
    const staging = readdirSync(parent).find((name) => name.startsWith(".chipper-browser-update-")) ?? "";
    const { renameSync } = await import("node:fs");
    renameSync(join(parent, staging, "Chipper Browser.app"), join(parent, staging, "gone.app"));
    apply();
    expect(which()).toBe("old");
  });

  it("asks to be moved when it runs from the copy macOS makes of a download", () => {
    const installer = installerFor({ ...base, platform: "darwin", execPath: "/private/var/folders/x/AppTranslocation/1/d/Chipper Browser.app/Contents/MacOS/Chipper Browser" });
    expect(installer?.problem()).toContain("Applications");
  });

  it("only cleans its own leftovers", async () => {
    const { installer, parent, calls } = mac();
    mkdirSync(join(parent, ".chipper-browser-update-Ab12Cd"));
    mkdirSync(join(parent, ".chipper-browser-update-notes"));
    await installer.cleanUp();
    expect(calls).toEqual(["rm staging"]);
  });
});

describe("on Linux", () => {
  it.skipIf(process.platform === "win32")("replaces the AppImage, and opens it once this one has ended", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chipper-installer-"));
    const image = join(dir, "Chipper it's.AppImage");
    const download = join(dir, "download");
    writeFileSync(image, "old");
    writeFileSync(download, "new");
    const started: (readonly string[])[] = [];
    const installer = installerFor({ ...base, platform: "linux", execPath: "/tmp/.mount/x", env: { APPIMAGE: image }, start: (command, args) => void started.push([command, ...args]) });
    expect(installer?.problem()).toBeNull();
    const apply = await installer?.prepare(download, "1.1.0");
    expect(readFileSync(image, "utf8")).toBe("old");
    apply?.();
    expect(readFileSync(image, "utf8")).toBe("new");
    expect(statSync(image).mode & 0o777).toBe(0o755);
    expect(started[0]?.slice(-2)).toEqual(["42", image]);
    writeFileSync(join(dir, ".Chipper it's.AppImage.update-1.0.5"), "left");
    await installer?.cleanUp();
    expect(readdirSync(dir).sort()).toEqual(["Chipper it's.AppImage", "download"]);
  });

  it("refuses when it does not run from an AppImage", () => {
    expect(installerFor({ ...base, platform: "linux", execPath: "/usr/bin/x" })?.problem()).not.toBeNull();
  });
});

describe("on Windows", () => {
  it("starts the installer without a window, as the app quits", async () => {
    const started: (readonly string[])[] = [];
    const installer = installerFor({ ...base, platform: "win32", execPath: "C:\\x.exe", start: (command, args) => void started.push([command, ...args]) });
    const apply = await installer?.prepare("C:\\setup.exe", "1.1.0");
    expect(started).toEqual([]);
    apply?.();
    expect(started).toEqual([["C:\\setup.exe", "--updated", "/S", "--force-run"]]);
  });
});

it("there is none on another system", () => {
  expect(installerFor({ ...base, platform: "freebsd", execPath: "/x" })).toBeNull();
  expect(existsSync("/x")).toBe(false);
});
