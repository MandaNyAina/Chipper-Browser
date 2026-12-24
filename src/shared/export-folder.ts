/**
 * Where a program connected over MCP may have a test exported: what can be told from the text alone.
 * The main process checks the folder itself (`main/mcp/export.ts`). Pure.
 */

import { LibraryError } from "./library";

const MAX_FOLDER_BYTES = 1024;
const STEM = /^([a-z0-9][a-z0-9-]{0,63})(?:\.spec\.ts)?$/u;

/** The folder without its last slash. Only a path written in full: no `..`, no `~`, nothing invisible. */
export function checkExportFolder(folder: string): string {
  const path = folder.replace(/(?<=.)\/$/u, "");
  const parts = path.split("/").slice(1);
  const isPlain =
    path.startsWith("/") &&
    path !== "/" &&
    parts.every((part) => part !== "" && part !== "." && part !== "..") &&
    !/\p{Cc}/u.test(path) &&
    new TextEncoder().encode(path).length <= MAX_FOLDER_BYTES;
  if (!isPlain) {
    throw new LibraryError("The export folder must be the full path of a folder, without `..`.");
  }
  return path;
}

/** The name of the file without `.spec.ts`: the one asked for, else that of the test. */
export function exportStem(asked: string | null, fileName: string): string {
  const stem = STEM.exec(asked ?? fileName)?.[1];
  if (stem === undefined) {
    throw new LibraryError("The file name of a test is made of a-z, 0-9 and -, with or without .spec.ts.");
  }
  return stem;
}
