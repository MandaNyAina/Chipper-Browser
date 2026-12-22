/**
 * File helpers shared by the stores: capped reads, atomic private writes, and backing up a
 * file we could not understand instead of overwriting it.
 *
 * Ported from `chipper-core::fsutil`.
 */

import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";

/** Raised when a file is bigger than the cap the caller set. */
export class FileTooLargeError extends Error {
  constructor(path: string, maxBytes: number) {
    super(`${path} is larger than ${String(maxBytes)} bytes`);
    this.name = "FileTooLargeError";
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Reads a UTF-8 text file of at most `maxBytes`. Returns `null` when it does not exist and
 * throws for every other problem (unreadable, too large), so a caller never mistakes a broken
 * file for an empty one.
 */
export async function readCapped(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (info.size > maxBytes) {
      throw new FileTooLargeError(path, maxBytes);
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Writes `data` to `path` atomically: a private temporary file (0600) in the same directory
 * (created 0700), flushed to disk, then renamed over the target. A crash never leaves a
 * half-written file.
 */
export async function writeAtomic(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, path);
  } catch (error) {
    // Best effort: the rename error is what the caller needs to see, not a cleanup failure.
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

/**
 * Moves a file we could not parse to `<file>.bak` (or `.bak.1`, `.bak.2`... so an existing
 * backup is never replaced), so that the next write cannot destroy it.
 */
export async function backUp(path: string): Promise<string> {
  let target = `${path}.bak`;
  for (let attempt = 1; await exists(target); attempt += 1) {
    target = `${path}.bak.${String(attempt)}`;
  }
  await rename(path, target);
  return target;
}
