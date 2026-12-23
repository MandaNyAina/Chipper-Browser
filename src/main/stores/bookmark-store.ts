/**
 * Bookmarks stored as a JSON array of `{"title","url"}` in one file.
 *
 * Ported from `chipper-core::bookmarks`. A file that cannot be understood is first moved to
 * `<file>.bak` (never replacing an older backup) so the next write cannot destroy it. A failed
 * write refuses the change and leaves the list as it was.
 *
 * Failure policy (fail closed): when the file cannot be read, or cannot be moved aside, the
 * store is *locked*: it lists nothing and refuses every edit, so the file is never overwritten.
 * A file that parsed but lost entries (too long a URL, not a web page, over the cap) is copied
 * to a backup first, so the next write cannot destroy what was dropped.
 */

import { backUp, copyBackUp, readCapped, writeAtomic } from "../fs-util";

/** Largest bookmarks file read, in bytes. */
export const MAX_BOOKMARKS_BYTES = 4 * 1024 * 1024;
/** Most bookmarks kept. */
export const MAX_BOOKMARKS = 10_000;
/** Longest bookmark URL, in bytes. */
export const MAX_BOOKMARK_URL_BYTES = 2048;
/** Longest bookmark title, in characters. */
export const MAX_BOOKMARK_TITLE_CHARS = 200;

/** One bookmark. */
export interface Bookmark {
  readonly title: string;
  readonly url: string;
}

/** A change the store refused. `message` is shown to the user. */
export class BookmarkError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BookmarkError";
  }
}

/**
 * Identity of a bookmarked page: the parsed URL without fragment and trailing `/`s; the
 * trimmed raw text for anything unparsable.
 */
export function pageKey(url: string): string {
  const text = url.trim();
  try {
    const parsed = new URL(text);
    parsed.hash = "";
    return parsed.href.replace(/\/+$/u, "");
  } catch {
    return text.replace(/\/+$/u, "");
  }
}

function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function cleanTitle(title: string, url: string): string {
  const oneLine = title.replace(/[\p{Cc}\s]+/gu, " ").trim();
  const cut = Array.from(oneLine).slice(0, MAX_BOOKMARK_TITLE_CHARS).join("");
  return cut === "" ? url : cut;
}

/** The bookmarks of a file, and whether any entry was left out. */
interface ParsedBookmarks {
  readonly items: Bookmark[];
  readonly dropped: boolean;
}

function parseBookmarks(text: string): ParsedBookmarks | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) {
    return null;
  }
  const encoder = new TextEncoder();
  const items: Bookmark[] = [];
  let dropped = false;
  for (const item of data as readonly unknown[]) {
    if (typeof item !== "object" || item === null) {
      return null;
    }
    const { title, url } = item as Record<string, unknown>;
    if (typeof url !== "string" || typeof title !== "string") {
      return null;
    }
    if (encoder.encode(url).length <= MAX_BOOKMARK_URL_BYTES && isWebUrl(url) && items.length < MAX_BOOKMARKS) {
      items.push({ title: cleanTitle(title, url), url });
    } else {
      dropped = true;
    }
  }
  return { items, dropped };
}

const LOCKED_MESSAGE = "The bookmarks file could not be read, so it is left untouched.";

/** The file-backed bookmark list. Create it, `await load()`, then read and edit. */
export class BookmarkStore {
  private items: readonly Bookmark[] = [];
  /** `pageKey` of every bookmark: `contains` runs for every tab on every tab-list update. */
  private keys: ReadonlySet<string> = new Set();
  private locked: string | null = null;
  private lockCause: unknown;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly file: string) {}

  /**
   * Reads the file. A missing file is an empty list; a file that is not a valid list is moved
   * aside to a backup first; a file that cannot be read (or backed up) locks the store.
   */
  async load(): Promise<void> {
    try {
      const text = await readCapped(this.file, MAX_BOOKMARKS_BYTES);
      let items: readonly Bookmark[] = [];
      if (text !== null) {
        const parsed = parseBookmarks(text);
        if (parsed === null) {
          await backUp(this.file);
        } else {
          if (parsed.dropped) {
            await copyBackUp(this.file);
          }
          items = parsed.items;
        }
      }
      this.setItems(items);
      this.locked = null;
      this.lockCause = undefined;
    } catch (cause) {
      this.setItems([]);
      this.locked = LOCKED_MESSAGE;
      this.lockCause = cause;
    }
    this.notify();
  }

  /** Why edits are refused (the file could not be read or backed up), or `null`. */
  get lockedReason(): string | null {
    return this.locked;
  }

  /** What made the store lock, for the log (use `errorCode`, never the message). */
  get lockedCause(): unknown {
    return this.lockCause;
  }

  /** The bookmarks, oldest first. */
  list(): readonly Bookmark[] {
    return this.items;
  }

  /** Whether the page (fragment and trailing `/` ignored) is bookmarked. */
  contains(url: string): boolean {
    return this.keys.has(pageKey(url));
  }

  /** Calls `listener` after every change; returns the function that stops it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Adds the page, or removes it when it is already bookmarked. Resolves to `true` if added. */
  toggle(title: string, url: string): Promise<boolean> {
    return this.edit((items) => {
      const key = pageKey(url);
      if (this.keys.has(key)) {
        return { items: items.filter((bookmark) => pageKey(bookmark.url) !== key), result: false };
      }
      if (!isWebUrl(url) || new TextEncoder().encode(url).length > MAX_BOOKMARK_URL_BYTES) {
        throw new BookmarkError("Only web pages can be bookmarked.");
      }
      if (items.length >= MAX_BOOKMARKS) {
        throw new BookmarkError("There are too many bookmarks.");
      }
      return { items: [...items, { title: cleanTitle(title, url), url }], result: true };
    });
  }

  /** Removes the page. Resolves to `true` if it was bookmarked. */
  remove(url: string): Promise<boolean> {
    return this.edit((items) => {
      const key = pageKey(url);
      const kept = items.filter((bookmark) => pageKey(bookmark.url) !== key);
      return { items: kept, result: kept.length !== items.length };
    });
  }

  /** Runs one edit at a time; a failed write rolls the list back and rejects. */
  private edit<T>(change: (items: readonly Bookmark[]) => { items: readonly Bookmark[]; result: T }): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.locked !== null) {
        throw new BookmarkError(this.locked);
      }
      const { items, result } = change(this.items);
      if (items === this.items || items.length === this.items.length && items.every((b, i) => b === this.items[i])) {
        return result;
      }
      try {
        await writeAtomic(this.file, `${JSON.stringify(items, null, 2)}\n`);
      } catch (cause) {
        throw new BookmarkError("The bookmarks could not be saved, so nothing was changed.", { cause });
      }
      this.setItems(items);
      this.notify();
      return result;
    };
    const result = this.pending.then(run, run);
    this.pending = result.catch(() => undefined);
    return result;
  }

  private setItems(items: readonly Bookmark[]): void {
    this.items = items;
    this.keys = new Set(items.map((bookmark) => pageKey(bookmark.url)));
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}
