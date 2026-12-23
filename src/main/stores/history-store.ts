/**
 * Local browsing history: what the user visited, kept in the profile only, to list on
 * `chipper://history` and to suggest addresses already seen. Nothing here is ever sent
 * anywhere, and no request (favicon or other) is made for it.
 *
 * Ported from `chipper-core::history` (recording rules, caps, search folding). Pruning keeps
 * the most recently visited pages; the Rust version ranks by "frecency", which this port
 * leaves for the suggestion list.
 *
 * Only plain web pages are recorded: http(s), no credentials in the URL, at most
 * {@link MAX_URL_BYTES} bytes, and nothing the blocklist lists. A file that cannot be read is
 * never overwritten: the store stays *unavailable* (no recording, no suggestions).
 */

import { backUp, readCapped, writeAtomic } from "../fs-util";

/** Most pages kept. */
export const MAX_ENTRIES = 5000;
/** Longest recorded URL, in bytes. */
export const MAX_URL_BYTES = 2048;
/** Longest recorded title, in characters. */
export const MAX_TITLE_CHARS = 200;
/** Most rows `recent` returns. */
export const MAX_LIST = 500;
/** Most words used from a search text. */
export const MAX_TOKENS = 4;
/** Largest history file read, in bytes. */
export const MAX_HISTORY_FILE_BYTES = 16 * 1024 * 1024;
/** A second visit to the same page within this window is not counted again. */
export const DUPLICATE_WINDOW_MS = 30_000;

/**
 * How long changes wait before they are written. A visit happens on every page load: the file
 * (up to a few hundred KB) is rewritten at most this often, and `flush` writes at once on quit.
 */
export const SAVE_DELAY_MS = 10_000;

/** One recorded page. */
export interface HistoryEntry {
  readonly url: string;
  readonly title: string;
  readonly visits: number;
  /** Milliseconds since the Unix epoch of the last visit. */
  readonly last: number;
}

/**
 * The canonical form of `url` (no fragment) if it may be recorded, else `null`: http(s),
 * no userinfo, within {@link MAX_URL_BYTES}, and not blocked.
 */
export function recordableUrl(url: string, isBlocked: (url: string) => boolean): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  parsed.hash = "";
  const canonical = parsed.href;
  if (new TextEncoder().encode(canonical).length > MAX_URL_BYTES || isBlocked(canonical)) {
    return null;
  }
  return canonical;
}

/** A title as stored: one line, no control characters, at most {@link MAX_TITLE_CHARS}. */
export function cleanTitle(title: string): string {
  const oneLine = title.replace(/[\p{Cc}\s]+/gu, " ").trim();
  return Array.from(oneLine).slice(0, MAX_TITLE_CHARS).join("");
}

/** Lowercase, accents removed: what search compares. */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

function parseEntries(text: string, isBlocked: (url: string) => boolean): HistoryEntry[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || !("entries" in data) || !Array.isArray(data.entries)) {
    return null;
  }
  const byUrl = new Map<string, HistoryEntry>();
  for (const item of data.entries as readonly unknown[]) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const { url, title, visits, last } = item as Record<string, unknown>;
    if (typeof url !== "string" || typeof last !== "number" || !Number.isFinite(last)) {
      continue;
    }
    // The same rules as for a live visit: a hand-edited file cannot smuggle in a
    // `javascript:` or `chipper://` URL that would later be offered as a suggestion.
    const canonical = recordableUrl(url, isBlocked);
    if (canonical === null) {
      continue;
    }
    byUrl.set(canonical, {
      url: canonical,
      title: typeof title === "string" ? cleanTitle(title) : "",
      visits: typeof visits === "number" && Number.isInteger(visits) && visits > 0 ? visits : 1,
      last,
    });
  }
  // Newest first, cut once: a file that grew past the cap (hand edit, older version) does not
  // stay over it until the next visits trim it one entry at a time.
  const all = [...byUrl.values()];
  return all.length > MAX_ENTRIES ? all.sort((a, b) => b.last - a.last).slice(0, MAX_ENTRIES) : all;
}

/** The file-backed history. Create it, `await load()`, then record and read. */
export class HistoryStore {
  private entries = new Map<string, HistoryEntry>();
  private available = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private pending: Promise<void> = Promise.resolve();

  /**
   * @param file where the history is kept
   * @param isBlocked the blocklist's answer for a URL (a listed page is never recorded)
   * @param onError called when the history could not be saved
   * @param now the clock, in milliseconds (injected by tests)
   * @param saveDelayMs how long a change waits before it is written (injected by tests)
   */
  constructor(
    private readonly file: string,
    private readonly isBlocked: (url: string) => boolean,
    private readonly onError: (error: unknown) => void,
    private readonly now: () => number = Date.now,
    private readonly saveDelayMs: number = SAVE_DELAY_MS,
  ) {}

  /** Reads the file. Until this succeeds the store records and suggests nothing. */
  async load(): Promise<void> {
    try {
      const text = await readCapped(this.file, MAX_HISTORY_FILE_BYTES);
      if (text !== null) {
        const parsed = parseEntries(text, this.isBlocked);
        if (parsed === null) {
          await backUp(this.file);
        } else {
          this.entries = new Map(parsed.map((entry) => [entry.url, entry]));
        }
      }
      this.available = true;
    } catch (error) {
      this.available = false;
      this.onError(error);
    }
  }

  /** How many pages are kept. */
  get total(): number {
    return this.entries.size;
  }

  /** Records a visit. Returns `false` when the page may not be recorded. */
  visit(url: string, title: string): boolean {
    if (!this.available) {
      return false;
    }
    const canonical = recordableUrl(url, this.isBlocked);
    if (canonical === null) {
      return false;
    }
    const now = this.now();
    const previous = this.entries.get(canonical);
    const repeated = previous !== undefined && now - previous.last < DUPLICATE_WINDOW_MS;
    const cleaned = cleanTitle(title);
    this.entries.set(canonical, {
      url: canonical,
      title: cleaned === "" ? (previous?.title ?? "") : cleaned,
      visits: previous === undefined ? 1 : previous.visits + (repeated ? 0 : 1),
      last: repeated ? previous.last : now,
    });
    this.prune();
    this.scheduleSave();
    return true;
  }

  /** Updates the title of a recorded page (it often arrives after the load). */
  setTitle(url: string, title: string): void {
    const canonical = recordableUrl(url, this.isBlocked);
    const previous = canonical === null ? undefined : this.entries.get(canonical);
    const cleaned = cleanTitle(title);
    if (previous === undefined || cleaned === "" || cleaned === previous.title) {
      return;
    }
    this.entries.set(previous.url, { ...previous, title: cleaned });
    this.scheduleSave();
  }

  /** Pages whose title or address contains every word of `filter`, newest first. */
  recent(filter: string, limit: number = MAX_LIST): HistoryEntry[] {
    if (!this.available) {
      return [];
    }
    const words = fold(filter).split(/\s+/u).filter((word) => word !== "").slice(0, MAX_TOKENS);
    return [...this.entries.values()]
      .filter((entry) => {
        const haystack = fold(`${entry.title} ${entry.url}`);
        return words.every((word) => haystack.includes(word));
      })
      .sort((a, b) => b.last - a.last)
      .slice(0, Math.min(limit, MAX_LIST));
  }

  /** Forgets one page. Returns `true` if it was recorded. */
  delete(url: string): boolean {
    const canonical = recordableUrl(url, () => false);
    const removed = canonical !== null && this.entries.delete(canonical);
    if (removed) {
      this.scheduleSave();
    }
    return removed;
  }

  /** Forgets everything. */
  clear(): void {
    if (this.available && this.entries.size > 0) {
      this.entries = new Map();
      this.scheduleSave();
    }
  }

  /** Writes now what is waiting to be written, and resolves once it is on disk. */
  async flush(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.enqueueSave();
    }
    await this.pending;
  }

  private prune(): void {
    if (this.entries.size <= MAX_ENTRIES) {
      return;
    }
    // One pass for the oldest entry, repeated per excess entry (a visit adds one, so one pass in
    // practice): no sort of the whole map per visit.
    while (this.entries.size > MAX_ENTRIES) {
      let oldest: HistoryEntry | undefined;
      for (const entry of this.entries.values()) {
        if (oldest === undefined || entry.last < oldest.last) {
          oldest = entry;
        }
      }
      if (oldest === undefined) {
        return;
      }
      this.entries.delete(oldest.url);
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) {
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.enqueueSave();
    }, this.saveDelayMs);
    this.saveTimer.unref();
  }

  /** One write at a time, always of the latest state. */
  private enqueueSave(): void {
    this.pending = this.pending.then(async () => {
      const snapshot = JSON.stringify({ version: 1, entries: [...this.entries.values()] });
      try {
        await writeAtomic(this.file, `${snapshot}\n`);
      } catch (error) {
        this.onError(error);
      }
    });
  }
}
