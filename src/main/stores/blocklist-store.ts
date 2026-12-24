/**
 * The user's blocklist, backed by a plain-text file: one pattern per line, `#` starts a
 * comment, `#off <pattern>` is a disabled entry. The raw lines are kept so an edit only
 * touches the affected line and the user's comments survive.
 *
 * Ported from `chipper-core::blocklist` (the `Blocklist` file type).
 *
 * Failure policy (fail closed): when the file cannot be read, the store is *locked*: it blocks
 * nothing it cannot read, and every edit is refused so the file is never overwritten. A failed
 * write refuses the edit and changes nothing.
 */

import { normalizePattern, PatternIndex } from "../../shared/blocklist";
import { readCapped, writeAtomic, serialQueue } from "../fs-util";

/** Largest blocklist file read, in bytes. */
export const MAX_BLOCKLIST_BYTES = 4 * 1024 * 1024;

/** One blocklist entry: a normalized pattern and whether it is active. */
export interface BlocklistEntry {
  readonly pattern: string;
  readonly enabled: boolean;
}

/** An edit the store refused. `message` is shown to the user. */
export class BlocklistError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BlocklistError";
  }
}

/** First wait before a locked store reads its file again; it doubles up to {@link RETRY_MAX_MS}. */
export const RETRY_FIRST_MS = 5000;
/** Longest wait between two retries. */
export const RETRY_MAX_MS = 5 * 60 * 1000;

const LOCKED_MESSAGE = "The blocklist file could not be read, so it is left untouched.";

/** Classifies one raw line: an entry, or `null` for a blank, comment or unusable line. */
function parseLine(line: string): BlocklistEntry | null {
  const text = line.trim();
  if (text === "") {
    return null;
  }
  if (text.slice(0, 4).toLowerCase() === "#off" && /^\s/u.test(text.slice(4))) {
    const pattern = normalizePattern(text.slice(4).trim());
    return pattern === null ? null : { pattern, enabled: false };
  }
  if (text.startsWith("#")) {
    return null;
  }
  const pattern = normalizePattern(text);
  return pattern === null ? null : { pattern, enabled: true };
}

/** Entries in file order; a pattern listed twice stays enabled if any of its lines is. */
function parseEntries(lines: readonly string[]): BlocklistEntry[] {
  const entries: BlocklistEntry[] = [];
  const positions = new Map<string, number>();
  for (const line of lines) {
    const entry = parseLine(line);
    if (entry === null) {
      continue;
    }
    const position = positions.get(entry.pattern);
    const previous = position === undefined ? undefined : entries[position];
    if (position !== undefined && previous !== undefined) {
      entries[position] = { pattern: previous.pattern, enabled: previous.enabled || entry.enabled };
    } else {
      positions.set(entry.pattern, entries.length);
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * Splits at `\r\n`, `\n` and a lone `\r` alike (a file edited on any system must not collapse
 * into one unparsable line, which would silently stop blocking its sites). A final line
 * terminator does not start an empty line, or every save would add a blank line.
 */
function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/u);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

function lineFor(entry: BlocklistEntry): string {
  return entry.enabled ? entry.pattern : `#off ${entry.pattern}`;
}

/** The file-backed blocklist. Create it, `await load()`, then read and edit. */
export class BlocklistStore {
  private lines: readonly string[] = [];
  private entries: readonly BlocklistEntry[] = [];
  private index = PatternIndex.build([]);
  private locked: string | null = null;
  private lockCause: unknown;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelay: number;
  private readonly queue = serialQueue();
  private readonly listeners = new Set<() => void>();

  /**
   * @param file where the blocklist is kept
   * @param firstRetryMs wait before the first background re-read of a file that failed to read
   */
  constructor(
    private readonly file: string,
    private readonly firstRetryMs: number = RETRY_FIRST_MS,
  ) {
    this.retryDelay = firstRetryMs;
  }

  /**
   * Reads the file. A missing file is an empty list; any other failure (unreadable, too large,
   * not valid UTF-8) locks the store, which then re-reads the file in the background with a
   * growing delay (a transient error must not leave the user unprotected until the next start).
   */
  async load(): Promise<void> {
    try {
      const text = await readCapped(this.file, MAX_BLOCKLIST_BYTES);
      this.lines = text === null ? [] : splitLines(text);
      this.locked = null;
      this.lockCause = undefined;
      this.retryDelay = this.firstRetryMs;
    } catch (cause) {
      this.lines = [];
      this.locked = LOCKED_MESSAGE;
      this.lockCause = cause;
      this.scheduleRetry();
    }
    this.refresh();
  }

  /** What made the store lock, for the log (use `errorCode`, never the message). */
  get lockedCause(): unknown {
    return this.lockCause;
  }

  /** Stops the background retry (shutdown, tests). */
  dispose(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(): void {
    this.dispose();
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.load();
    }, delay);
    this.retryTimer.unref();
  }

  /** Why edits are refused (the file could not be read), or `null`. */
  get lockedReason(): string | null {
    return this.locked;
  }

  /** Every entry, enabled or not, in file order. */
  list(): readonly BlocklistEntry[] {
    return this.entries;
  }

  /** The active patterns. */
  patterns(): string[] {
    return this.entries.filter((entry) => entry.enabled).map((entry) => entry.pattern);
  }

  /** Whether `url` is blocked by an active pattern. */
  isBlocked(url: URL): boolean {
    return this.index.isBlocked(url);
  }

  /** As {@link isBlocked}, for an address as text. One that does not parse is on no list. */
  isBlockedAddress(url: string): boolean {
    return URL.canParse(url) && this.isBlocked(new URL(url));
  }

  /** Calls `listener` after every change; returns the function that stops it. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Adds a pattern (a pasted URL is reduced to its host/path), or re-enables it. */
  add(input: string): Promise<void> {
    return this.edit(() => {
      const pattern = normalizePattern(input);
      if (pattern === null) {
        throw new BlocklistError(`"${input.trim()}" is not a usable site pattern.`);
      }
      const existing = this.entries.find((entry) => entry.pattern === pattern);
      if (existing === undefined) {
        return [...this.lines, pattern];
      }
      return existing.enabled ? null : this.replaceLines(pattern, true);
    });
  }

  /** Removes every line of a pattern. Removing an unknown pattern changes nothing. */
  remove(pattern: string): Promise<void> {
    return this.edit(() => {
      const kept = this.lines.filter((line) => parseLine(line)?.pattern !== pattern);
      return kept.length === this.lines.length ? null : kept;
    });
  }

  /** Enables or disables a pattern, keeping its place in the file. */
  setEnabled(pattern: string, enabled: boolean): Promise<void> {
    return this.edit(() => {
      const entry = this.entries.find((candidate) => candidate.pattern === pattern);
      if (entry === undefined || entry.enabled === enabled) {
        return null;
      }
      return this.replaceLines(pattern, enabled);
    });
  }

  /** The lines with every line of `pattern` collapsed into one, enabled or not. */
  private replaceLines(pattern: string, enabled: boolean): string[] {
    const next: string[] = [];
    let placed = false;
    for (const line of this.lines) {
      if (parseLine(line)?.pattern !== pattern) {
        next.push(line);
      } else if (!placed) {
        next.push(lineFor({ pattern, enabled }));
        placed = true;
      }
    }
    return next;
  }

  /** Runs one edit at a time: `change` returns the new lines, or `null` for "nothing to do". */
  private edit(change: () => readonly string[] | null): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.locked !== null) {
        throw new BlocklistError(this.locked);
      }
      const next = change();
      if (next === null) {
        return;
      }
      try {
        await writeAtomic(this.file, next.length === 0 ? "" : `${next.join("\n")}\n`);
      } catch (cause) {
        throw new BlocklistError("The blocklist could not be saved, so nothing was changed.", { cause });
      }
      this.lines = next;
      this.refresh();
    };
    return this.queue(run);
  }

  private refresh(): void {
    this.entries = parseEntries(this.lines);
    this.index = PatternIndex.build(this.patterns());
    // Copy first: a listener may unsubscribe while we iterate.
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}
