/**
 * File helpers shared by the stores: capped reads, atomic private writes, and backing up a
 * file we could not understand instead of overwriting it.
 *
 * Ported from `chipper-core::fsutil`.
 */

import { copyFile, constants, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

/** Raised when a file is bigger than the cap the caller set. */
export class FileTooLargeError extends Error {
  constructor(maxBytes: number) {
    // No path in the message: a path can carry the user's name.
    super(`file is larger than ${String(maxBytes)} bytes`);
    this.name = "FileTooLargeError";
  }
}

/** Raised when a text file is not valid UTF-8: decoding it lossily would rewrite it damaged. */
export class InvalidTextError extends Error {
  constructor() {
    super("file is not valid UTF-8");
    this.name = "InvalidTextError";
  }
}

/** Raised when a path that must hold a file names something else (a FIFO, a device...). */
export class NotRegularFileError extends Error {
  constructor() {
    super("not a regular file");
    this.name = "NotRegularFileError";
  }
}

/** Whether a file operation failed because there is nothing there. */
export function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Runs jobs one at a time, in the order asked. One that fails does not stop the next. */
export function serialQueue(): <T>(job: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (job) => {
    const result = last.then(job, job);
    last = result.catch(() => undefined);
    return result;
  };
}

/**
 * A short, log-safe description of a failure: the system error code (`EACCES`...) or the
 * error's class name. Never the message, which may carry a path.
 */
export function errorCode(error: unknown): string {
  if (error instanceof Error) {
    return "code" in error && typeof error.code === "string" ? error.code : error.name;
  }
  return "unknown";
}

/**
 * An error's message for the log, with every word that looks like a path or a URL (anything
 * holding a slash) replaced: system messages quote the path, which carries the user's name.
 */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "unknown error";
  return `${errorCode(error)}: ${message.replace(/\S*[/\\]\S*/gu, "<redacted>")}`;
}

/**
 * Reads a file of at most `maxBytes`. Returns `null` when it does not exist and throws for
 * every other problem (unreadable, too large), so a caller never mistakes a broken file for an
 * empty one. The size is checked on the open handle and again on what was read.
 */
export async function readCappedBuffer(path: string, maxBytes: number): Promise<Buffer | null> {
  let handle;
  try {
    // O_NOFOLLOW: a symlink planted in the profile folder (to a device, a huge file or another
    // user's file) is refused (ELOOP), and the store locks instead of reading it.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      // A FIFO or device has no honest size: reading it could block or never end.
      throw new NotRegularFileError();
    }
    if (info.size > maxBytes) {
      throw new FileTooLargeError(maxBytes);
    }
    const data = await handle.readFile();
    if (data.length > maxBytes) {
      throw new FileTooLargeError(maxBytes);
    }
    return data;
  } finally {
    await handle.close();
  }
}

/**
 * Reads a UTF-8 text file of at most `maxBytes`, `null` when missing. Invalid UTF-8 throws
 * {@link InvalidTextError}: the stores lock instead of rewriting a file they decoded lossily.
 */
export async function readCapped(path: string, maxBytes: number): Promise<string | null> {
  const data = await readCappedBuffer(path, maxBytes);
  if (data === null) {
    return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new InvalidTextError();
  }
}

/**
 * Writes `data` to `path` atomically: a private temporary file (0600) in the same directory
 * (created 0700), flushed to disk, then renamed over the target. A crash never leaves a
 * half-written file, and the temporary file is removed whenever any step fails.
 */
export async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`;
  // "wx" = O_CREAT | O_EXCL: never follows a symlink planted at the predictable temporary name.
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (error) {
    // Best effort: the original error is what the caller needs to see, not a cleanup failure.
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** `<file>.bak`, or `.bak.1`, `.bak.2`... : the first name that is free. */
async function freeBackupName(path: string): Promise<string> {
  let target = `${path}.bak`;
  for (let attempt = 1; await exists(target); attempt += 1) {
    target = `${path}.bak.${String(attempt)}`;
  }
  return target;
}

/**
 * Moves a file we could not parse to `<file>.bak` (or `.bak.1`, `.bak.2`... so an existing
 * backup is never replaced), so that the next write cannot destroy it.
 */
export async function backUp(path: string): Promise<string> {
  const target = await freeBackupName(path);
  await rename(path, target);
  return target;
}

/** Like {@link backUp} but copies: the file stays where it is (it is still mostly valid). */
export async function copyBackUp(path: string): Promise<string> {
  const target = await freeBackupName(path);
  // COPYFILE_EXCL: never replace a backup that appeared since the name was chosen.
  await copyFile(path, target, constants.COPYFILE_EXCL);
  return target;
}
