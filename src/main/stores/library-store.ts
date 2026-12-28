/**
 * The library in `<profile>/library`: one `<id>.json` per entry, and its last run (which holds the
 * texts read from pages) in `runs/<id>.json`, so that an entry can be copied without them.
 *
 * Fail closed: a file that cannot be read is listed with its error and never overwritten. File
 * names are random ids, never the entry's name.
 */

import { randomUUID } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { LibraryError, parseEntry, parseRunResult, type Entry, type ParseOptions, type RunResult } from "../../shared/library";
import { readCapped, writeAtomic, serialQueue, isNotFound } from "../fs-util";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_ENTRIES = 200;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const EXPORT_NAME = /^([a-z0-9][a-z0-9-]{0,63})\.spec\.ts$/u;
const UNREADABLE = "This file could not be read, so it is left untouched.";
const BAD_RUN = "The last result of this entry could not be read, so it is left untouched. New results cannot be kept. Deleting the entry clears it.";

export type LibraryItem =
  /** `runError`: there is a last run, and why it cannot be read. */
  | { readonly id: string; readonly entry: Entry; readonly lastRun: RunResult | null; readonly runError?: string }
  | { readonly id: string; readonly error: string };

/** Whether the store may read and delete `<id>.json`: any other file may be the user's own. */
export function isLibraryId(id: string): boolean {
  return UUID.test(id);
}

function checkId(id: string): string {
  if (!isLibraryId(id)) {
    throw new LibraryError("This is not a library id.");
  }
  return id;
}

/** `null` when missing. Throws a {@link LibraryError} that says nothing of the content. */
async function readJson<T>(file: string, parse: (json: unknown) => T): Promise<T | null> {
  try {
    const text = await readCapped(file, MAX_FILE_BYTES);
    return text === null ? null : parse(JSON.parse(text));
  } catch (error) {
    // No cause: a parser's error quotes the file.
    throw error instanceof LibraryError ? error : new LibraryError(UNREADABLE);
  }
}

/** Never writes what could not be read back. */
async function writeJson<T>(file: string, value: T, parse: (json: unknown) => T): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
    throw new LibraryError("This is too large to be saved.");
  }
  parse(JSON.parse(text));
  await writeAtomic(file, text);
}

async function remove(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

/** Whether something, a dangling symlink included, holds this path. */
async function isTaken(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }
    throw error;
  }
}

export class LibraryStore {
  private readonly queue = serialQueue();
  private readonly dir: string;

  constructor(
    profileDir: string,
    private readonly options: ParseOptions = {},
  ) {
    this.dir = join(profileDir, "library");
  }

  /** Every `.json` file, those not taken or unreadable with why. */
  async list(): Promise<LibraryItem[]> {
    const items: LibraryItem[] = [];
    // One at a time: bounds the memory held while reading.
    const ids = await this.names();
    let taken = 0;
    for (const id of ids) {
      if (!UUID.test(id)) {
        items.push({ id, error: "This file is not named like a library entry, so it is ignored." });
        continue;
      }
      taken += 1;
      if (taken > MAX_ENTRIES) {
        items.push({ id, error: "The library is full, so this file is ignored." });
        continue;
      }
      try {
        const entry = await this.get(id);
        if (entry !== null) {
          items.push(
            await this.lastRun(id).then(
              (lastRun) => ({ id, entry, lastRun }),
              (error: unknown) => ({ id, entry, lastRun: null, runError: error instanceof LibraryError ? error.message : UNREADABLE }),
            ),
          );
        }
      } catch (error) {
        items.push({ id, error: error instanceof LibraryError ? error.message : UNREADABLE });
      }
    }
    return items;
  }

  /** `null` when there is no such entry. Throws {@link LibraryError} when it cannot be read. */
  async get(id: string): Promise<Entry | null> {
    return readJson(this.entryFile(checkId(id)), (json) => parseEntry(json, this.options));
  }

  /** `null` when it never ran. Throws {@link LibraryError} when its last result cannot be read. */
  async lastRun(id: string): Promise<RunResult | null> {
    try {
      return await readJson(this.runFile(checkId(id)), parseRunResult);
    } catch (cause) {
      throw UUID.test(id) ? new LibraryError(BAD_RUN) : cause;
    }
  }

  /** Saves a new entry and returns its id. */
  add(entry: Entry): Promise<string> {
    return this.queue(async () => {
      if ((await this.names()).filter((name) => UUID.test(name)).length >= MAX_ENTRIES) {
        throw new LibraryError("The library is full. Delete an entry first.");
      }
      const id = randomUUID();
      await writeJson(this.entryFile(id), entry, (json) => parseEntry(json, this.options));
      return id;
    });
  }

  /** Removes an entry and its last run, even unreadable ones: the user asked. */
  async delete(id: string): Promise<void> {
    checkId(id);
    await this.queue(async () => {
      await remove(this.runFile(id));
      await remove(this.entryFile(id));
    });
  }

  /** Refused when the entry is gone or unreadable, or the previous run file cannot be read. */
  async setLastRun(id: string, result: RunResult): Promise<void> {
    checkId(id);
    await this.queue(async () => {
      if ((await this.get(id)) === null) {
        throw new LibraryError("This entry no longer exists.");
      }
      await this.lastRun(id);
      await writeJson(this.runFile(id), result, parseRunResult);
    });
  }

  /**
   * Writes an exported test in `exports/`, never over an earlier one, which the user may have
   * changed. `fileName` is `<letters-and-digits>.spec.ts`. Gives its path.
   */
  saveExport(fileName: string, code: string): Promise<string> {
    const stem = EXPORT_NAME.exec(fileName)?.[1];
    if (stem === undefined) {
      return Promise.reject(new LibraryError("This is not a name for an exported test."));
    }
    return this.queue(async () => {
      for (let count = 1; count <= MAX_ENTRIES; count++) {
        const path = join(this.dir, "exports", `${stem}${count === 1 ? "" : `-${String(count)}`}.spec.ts`);
        if (!(await isTaken(path))) {
          await writeAtomic(path, code);
          return path;
        }
      }
      throw new LibraryError("There are too many exports of this test.");
    });
  }

  /** Where an export is, or `null` when `name` is not the name of one. The file may be gone. */
  exportPath(name: string): string | null {
    return EXPORT_NAME.test(name) ? join(this.dir, "exports", name) : null;
  }

  /** The `.json` files without their extension, in a stable order. */
  private async names(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .sort();
  }

  private entryFile(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  private runFile(id: string): string {
    return join(this.dir, "runs", `${id}.json`);
  }
}
