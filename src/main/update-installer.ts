/**
 * Puts a downloaded and verified update in the place of the app, in the way of each system. What can
 * fail is done while the browser runs (`prepare`); `apply` runs as it quits and only swaps names, or
 * starts the installer. macOS and Linux keep the old app until the new one has its name.
 */

import { execFile, spawn } from "node:child_process";
import { accessSync, constants, renameSync } from "node:fs";
import { chmod, copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { UpdateError } from "../shared/update";

/** Runs as the app quits: synchronous, and never throws. */
export type Apply = () => void;

export interface Installer {
  /** Why this copy of the app cannot be replaced, or `null`. Asked before anything is downloaded. */
  problem(): string | null;
  prepare(file: string, version: string): Promise<Apply>;
  /** Removes what an earlier update left. Never rejects. */
  cleanUp(): Promise<void>;
}

export interface InstallerDeps {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly pid: number;
  /** `app.relaunch`. */
  readonly relaunch: () => void;
  readonly run?: (command: string, args: readonly string[]) => Promise<string>;
  readonly start?: (command: string, args: readonly string[]) => void;
}

const execute = promisify(execFile);
const STAGING = ".chipper-browser-update-";
const STAGING_NAME = /^\.chipper-browser-update-[A-Za-z0-9]{6}$/u;
const READ_ONLY = "Chipper cannot replace itself where it is installed. Move it to a folder of yours, then try again.";

const runCommand = async (command: string, args: readonly string[]): Promise<string> => (await execute(command, [...args])).stdout;

function startDetached(command: string, args: readonly string[]): void {
  const child = spawn(command, [...args], { detached: true, stdio: "ignore" });
  child.on("error", () => undefined); // The app is quitting: the old version is still there to open.
  child.unref();
}

function canWrite(...paths: readonly string[]): boolean {
  try {
    for (const path of paths) {
      accessSync(path, constants.W_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** The installer of this system, or `null` when there is none. */
export function installerFor(deps: InstallerDeps): Installer | null {
  const run = deps.run ?? runCommand;
  const start = deps.start ?? startDetached;
  switch (deps.platform) {
    case "darwin":
      return macInstaller(deps, run);
    case "win32":
      return windowsInstaller(start);
    case "linux":
      return linuxInstaller(deps, start);
    default:
      return null;
  }
}

function macInstaller({ execPath, relaunch }: InstallerDeps, run: NonNullable<InstallerDeps["run"]>): Installer {
  // <bundle>/Contents/MacOS/<name>
  const bundle = dirname(dirname(dirname(execPath)));
  const parent = dirname(bundle);
  return {
    problem: () => {
      if (!bundle.endsWith(".app")) {
        return READ_ONLY;
      }
      // macOS runs an app that was never moved after its download from a read-only copy.
      if (bundle.includes("/AppTranslocation/")) {
        return "Move Chipper Browser to the Applications folder, open it from there, then try again.";
      }
      return canWrite(parent, bundle) ? null : READ_ONLY;
    },
    prepare: async (file, version) => {
      // Next to the app, so on the same volume: a rename is then all the swap takes.
      const staging = await mkdtemp(join(parent, STAGING));
      try {
        await run("/usr/bin/ditto", ["-x", "-k", file, staging]);
        const apps = (await readdir(staging)).filter((name) => name.endsWith(".app"));
        const [name] = apps;
        if (name === undefined || apps.length > 1) {
          throw new UpdateError("the update does not hold the app");
        }
        const fresh = join(staging, name);
        await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", fresh]);
        const read = async (key: string, app: string): Promise<string> =>
          (await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")])).trim();
        if ((await read("CFBundleShortVersionString", fresh)) !== version || (await read("CFBundleIdentifier", fresh)) !== (await read("CFBundleIdentifier", bundle))) {
          throw new UpdateError("the update is not the version announced");
        }
        return () => {
          // Asked first: it opens whichever app has the name once this one is gone.
          relaunch();
          swap(bundle, fresh, join(staging, "previous.app"));
        };
      } catch (error) {
        await remove(staging);
        throw error;
      }
    },
    cleanUp: async () => {
      const names = await readdir(parent).catch(() => []);
      await Promise.all(names.filter((name) => STAGING_NAME.test(name)).map((name) => remove(join(parent, name))));
    },
  };

  /** Not Node's `rm`: Electron takes the archive of an app for a folder, and fails to delete it. */
  async function remove(path: string): Promise<void> {
    await run("/bin/rm", ["-rf", path]).catch(() => undefined);
  }
}

function swap(current: string, fresh: string, previous: string): void {
  try {
    renameSync(current, previous);
  } catch {
    return; // Nothing has moved.
  }
  try {
    renameSync(fresh, current);
  } catch {
    try {
      renameSync(previous, current);
    } catch {
      // Both renames of a folder just written to failed: nothing else can be done from here.
    }
  }
}

function windowsInstaller(start: NonNullable<InstallerDeps["start"]>): Installer {
  return {
    problem: () => null,
    // Per user, so without a question. It waits for the app to end, then opens the new one.
    prepare: (file) => Promise.resolve(() => { start(file, ["--updated", "/S", "--force-run"]); }),
    cleanUp: () => Promise.resolve(),
  };
}

/** Waits for the process `$1` to end, then becomes `$2`: a second copy started sooner would quit at once. */
const WAIT_THEN_OPEN = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; exec "$2"';

function linuxInstaller({ env, pid }: InstallerDeps, start: NonNullable<InstallerDeps["start"]>): Installer {
  // Set by the AppImage itself.
  const image = env.APPIMAGE ?? "";
  const prefix = `.${basename(image)}.update-`;
  return {
    problem: () => (image !== "" && canWrite(dirname(image), image) ? null : READ_ONLY),
    prepare: async (file, version) => {
      const fresh = join(dirname(image), `${prefix}${version}`);
      try {
        await copyFile(file, fresh);
        await chmod(fresh, 0o755);
      } catch (error) {
        await rm(fresh, { force: true }).catch(() => undefined);
        throw error;
      }
      return () => {
        try {
          renameSync(fresh, image);
        } catch {
          // The old one keeps its name, and is opened again.
        }
        start("/bin/sh", ["-c", WAIT_THEN_OPEN, "sh", String(pid), image]);
      };
    },
    cleanUp: async () => {
      if (image === "") {
        return;
      }
      const names = await readdir(dirname(image)).catch(() => []);
      await Promise.all(names.filter((name) => name.startsWith(prefix)).map((name) => rm(join(dirname(image), name), { force: true }).catch(() => undefined)));
    },
  };
}
