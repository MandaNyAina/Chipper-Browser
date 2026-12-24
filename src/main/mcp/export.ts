/**
 * Writes an exported test into a folder that a program connected over MCP named. Only a `.spec.ts`
 * file, always a new one, never in the browser's profile, and never through a link.
 */

import { open, realpath, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkExportFolder } from "../../shared/export-folder";
import { LibraryError } from "../../shared/library";

/** Of one name in one folder. */
const MAX_COPIES = 100;

function codeOf(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : null;
}

async function checkFolder(folder: string, profile: string): Promise<void> {
  let real: string;
  try {
    real = await realpath(folder);
  } catch (error) {
    throw new LibraryError(codeOf(error) === "ENOENT" ? "The export folder does not exist: create it first." : "The export folder cannot be reached.");
  }
  if (real !== folder) {
    throw new LibraryError("The export folder is reached through a link: give its real full path.");
  }
  if (!(await stat(folder)).isDirectory()) {
    throw new LibraryError("The export folder is not a folder.");
  }
  // By the identity of each folder above it, not by name: capitals and other spellings name the same one.
  const kept = await stat(profile);
  for (let at = folder; ; at = dirname(at)) {
    const info = await stat(at);
    if (info.dev === kept.dev && info.ino === kept.ino) {
      throw new LibraryError("The export folder is inside the browser's own profile.");
    }
    if (at === dirname(at)) {
      return;
    }
  }
}

/** Creates the file, or gives `false` when something holds its name. */
async function create(path: string, code: string): Promise<boolean> {
  let handle;
  try {
    // "wx" = O_CREAT | O_EXCL: never overwrites, never follows a link planted under the name.
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    if (codeOf(error) === "EEXIST") {
      return false;
    }
    throw new LibraryError("The file could not be written in this folder.");
  }
  try {
    await handle.writeFile(code);
    await handle.sync();
  } catch {
    await unlink(path).catch(() => undefined);
    throw new LibraryError("The file could not be written in this folder.");
  } finally {
    await handle.close();
  }
  return true;
}

/** Gives the path of the file written, `<stem>.spec.ts` or `<stem>-2.spec.ts`... */
export async function writeExport(folder: string, stem: string, code: string, profile: string): Promise<string> {
  const target = checkExportFolder(folder);
  await checkFolder(target, profile);
  for (let count = 1; count <= MAX_COPIES; count++) {
    const path = join(target, `${stem}${count === 1 ? "" : `-${String(count)}`}.spec.ts`);
    if (await create(path, code)) {
      return path;
    }
  }
  throw new LibraryError("There are too many exports of this test in that folder.");
}
