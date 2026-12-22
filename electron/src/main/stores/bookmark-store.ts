/**
 * Bookmarks stored as a JSON array of `{"title","url"}` in one file.
 *
 * Ported from `chipper-core::bookmarks`. A file that cannot be understood is first moved to
 * `<file>.bak` (never replacing an older backup) so the next write cannot destroy it. A failed
 * write refuses the change and leaves the list as it was.
 */

import { backUp, readCapped, writeAtomic } from "../fs-util";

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
  constructor(message: string) {
    super(message);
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

function parseBookmarks(text: string): Bookmark[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) {
    return null;
  }
  const bookmarks: Bookmark[] = [];
  for (const item of data as readonly unknown[]) {
    if (typeof item !== "object" || item === null) {
      return null;
    }
    const { title, url } = item as Record<string, unknown>;
    if (typeof url !== "string" || typeof title !== "string") {
      return null;
    }
    if (new TextEncoder().encode(url).length <= MAX_BOOKMARK_URL_BYTES && isWebUrl(url)) {
      bookmarks.push({ title: cleanTitle(title, url), url });
    }
  }
  return bookmarks.slice(0, MAX_BOOKMARKS);
}

/** The file-backed bookmark list. Create it, `await load()`, then read and edit. */
export class BookmarkStore {
  private items: readonly Bookmark[] = [];
  private pending: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly file: string) {}

  /**
   * Reads the file. A missing file is an empty list; a file that is not a valid list is moved
   * aside to a backup first.
   */
  async load(): Promise<void> {
    const text = await readCapped(this.file, MAX_BOOKMARKS_BYTES);
    if (text !== null) {
      const parsed = parseBookmarks(text);
      if (parsed === null) {
        await backUp(this.file);
        this.items = [];
      } else {
        this.items = parsed;
      }
    }
    this.notify();
  }

  /** The bookmarks, oldest first. */
  list(): readonly Bookmark[] {
    return this.items;
  }

  /** Whether the page (fragment and trailing `/` ignored) is bookmarked. */
  contains(url: string): boolean {
    const key = pageKey(url);
    return this.items.some((bookmark) => pageKey(bookmark.url) === key);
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
      if (items.some((bookmark) => pageKey(bookmark.url) === key)) {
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
      const { items, result } = change(this.items);
      if (items === this.items || items.length === this.items.length && items.every((b, i) => b === this.items[i])) {
        return result;
      }
      try {
        await writeAtomic(this.file, `${JSON.stringify(items, null, 2)}\n`);
      } catch {
        throw new BookmarkError("The bookmarks could not be saved, so nothing was changed.");
      }
      this.items = items;
      this.notify();
      return result;
    };
    const result = this.pending.then(run, run);
    this.pending = result.catch(() => undefined);
    return result;
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}
