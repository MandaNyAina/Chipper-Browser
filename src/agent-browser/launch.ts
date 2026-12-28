/**
 * Reads the launch file and checks the folders it names, before anything else runs. Synchronous: the
 * profile must be known before Electron is ready. Fail closed: there is no value to fall back on.
 */

import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { LaunchError, MAX_LAUNCH_BYTES, parseLaunch, type PreviewLaunch } from "../shared/preview-launch";

function readFile(path: string): string {
  let file: number;
  try {
    // Not blocking: a pipe under that name would wait for ever.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new LaunchError("the launch file could not be read");
  }
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.size > MAX_LAUNCH_BYTES) {
      throw new LaunchError("the launch file is not a file, or is too large");
    }
    const buffer = Buffer.alloc(MAX_LAUNCH_BYTES + 1);
    let size = 0;
    for (let read = -1; read !== 0 && size < buffer.length; size += read) {
      read = readSync(file, buffer, size, buffer.length - size, null);
    }
    return buffer.subarray(0, size).toString("utf8");
  } finally {
    closeSync(file);
  }
}

/** Whether `path` is `folder` or in it, by what they are and not by name: a link or capitals name the same one. */
function isWithin(path: string, folder: string): boolean {
  const wanted = statSync(folder, { throwIfNoEntry: false });
  if (wanted === undefined) {
    return false;
  }
  for (let at = realpathSync(path); ; at = dirname(at)) {
    const info = statSync(at);
    if (info.dev === wanted.dev && info.ino === wanted.ino) {
      return true;
    }
    if (at === dirname(at)) {
      return false;
    }
  }
}

/** The closest folder above `path` that is there, `path` itself included. */
function existing(path: string): string {
  let at = path;
  while (statSync(at, { throwIfNoEntry: false }) === undefined && at !== dirname(at)) {
    at = dirname(at);
  }
  return at;
}

/**
 * The one argument is the path of the file. `forbidden`: the profiles of the everyday browser, which this
 * application never reads nor writes.
 */
export function readLaunch(args: readonly string[], forbidden: readonly string[]): PreviewLaunch {
  const [path] = args;
  if (path === undefined || args.length !== 1 || path.startsWith("-")) {
    throw new LaunchError("this application is launched by another program, with the path of a launch file and nothing more");
  }
  const launch = parseLaunch(readFile(path));
  const refuseProfile = (): void => {
    for (const folder of forbidden) {
      // Both ways: a profile above the user's would hold it.
      const isAbove = statSync(launch.profile, { throwIfNoEntry: false }) !== undefined && statSync(folder, { throwIfNoEntry: false }) !== undefined && isWithin(folder, launch.profile);
      if (launch.profile === folder || isAbove || isWithin(existing(launch.profile), folder)) {
        throw new LaunchError("launch file: `profile` is, holds or is in the profile of Chipper Browser");
      }
    }
  };
  try {
    // Before it is made: nothing is written in the user's profile, not even a folder.
    refuseProfile();
    mkdirSync(launch.profile, { recursive: true, mode: 0o700 });
    refuseProfile();
    if (!statSync(launch.profile).isDirectory()) {
      throw new LaunchError("launch file: `profile` is not a folder");
    }
    if (realpathSync(launch.exports) !== launch.exports || !statSync(launch.exports).isDirectory()) {
      throw new LaunchError("launch file: `exports` must be an existing folder, by its real full path");
    }
  } catch (error) {
    // A system error quotes the path.
    throw error instanceof LaunchError ? error : new LaunchError("launch file: `profile` or `exports` cannot be reached");
  }
  return launch;
}
