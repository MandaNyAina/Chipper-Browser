/**
 * What the address bar suggests from what is typed: only pages the browser already knows (history
 * and bookmarks). Nothing typed leaves the computer. Ported from the Rust build
 * (`chipper-core::history`, `chipper-app::suggest_list`). Pure.
 */

import { MAX_SUGGESTION_ROWS } from "./bridge";

/** A link the browser knows, and why it does. */
export interface KnownLinks {
  readonly history: readonly { readonly url: string; readonly title: string; readonly visits: number; readonly last: number }[];
  readonly bookmarks: readonly { readonly url: string; readonly title: string }[];
}

export interface Suggestion {
  readonly url: string;
  readonly title: string;
}

/** Most words of what is typed that count. */
const MAX_WORDS = 4;
const MAX_QUERY_CHARS = 256;
const DAY_MS = 86_400_000;
/** Characters that show nothing or reorder the others: a page chooses its title. */
const UNSEEN = /[\p{Cc}\p{Cf}]/gu;

/** Lowercase, accents removed: what search compares. */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** The address without scheme, `www.` and the slash of an empty path: what a user types the start of. */
function shortAddress(url: URL): string {
  const rest = url.href.slice(url.protocol.length + 2).replace(/^www\./u, "");
  return url.pathname === "/" && url.search === "" && url.hash === "" ? rest.replace(/\/$/u, "") : rest;
}

interface Page {
  readonly url: string;
  title: string;
  visits: number;
  /** `null`: a bookmark never visited. */
  last: number | null;
  bookmarked: boolean;
  readonly host: string;
  readonly path: string;
}

/** A web address without credentials, or `null`: nothing else is ever offered. */
function webUrl(text: string): URL | null {
  if (!URL.canParse(text)) {
    return null;
  }
  const url = new URL(text);
  url.hash = "";
  const isWeb = url.protocol === "http:" || url.protocol === "https:";
  return isWeb && url.username === "" && url.password === "" ? url : null;
}

function pageOf(url: URL): Page {
  const path = fold(shortAddress(url));
  return { url: url.href, title: "", visits: 0, last: null, bookmarked: false, host: path.split(/[/?#]/u, 1)[0] ?? "", path };
}

/** History and bookmarks, one entry for each address. */
function pagesOf({ history, bookmarks }: KnownLinks): Iterable<Page> {
  const pages = new Map<string, Page>();
  const at = (text: string): Page | null => {
    const url = webUrl(text);
    if (url === null) {
      return null;
    }
    const page = pages.get(url.href) ?? pageOf(url);
    pages.set(url.href, page);
    return page;
  };
  for (const { url, title, visits, last } of history) {
    const page = at(url);
    if (page !== null) {
      Object.assign(page, { title, visits, last });
    }
  }
  for (const { url, title } of bookmarks) {
    const page = at(url);
    if (page !== null) {
      page.bookmarked = true;
      // A bookmark of a page without a title holds its address, which says nothing more.
      page.title = title === url ? page.title : title;
    }
  }
  return pages.values();
}

/** The words typed, folded; the scheme and `www.` of the first are not words. */
function wordsOf(query: string): string[] {
  return fold(query.slice(0, MAX_QUERY_CHARS))
    .split(/\s+/u)
    .map((word, index) => (index === 0 ? word.replace(/^[a-z]+:\/\//u, "").replace(/^www\./u, "") : word))
    .filter((word) => word !== "")
    .slice(0, MAX_WORDS);
}

/** How well one word matches a page, 100 apart; 0: it does not. */
function tierOf(word: string, { host, path }: Page, title: string): number {
  if (host.startsWith(word)) return 1000;
  if (path.startsWith(word)) return 800;
  if (host.split(/[.-]/u).some((label) => label.startsWith(word))) return 600;
  if (path.includes(word)) return 400;
  if (title.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(word))) return 300;
  return title.includes(word) ? 200 : 0;
}

/** Visits and a bookmark count, with diminishing returns; old visits count for less. */
function frecencyOf({ visits, last, bookmarked }: Page, now: number): number {
  const days = last === null ? 30 : (now - last) / DAY_MS;
  const recency = days < 1 ? 1 : days < 4 ? 0.8 : days < 14 ? 0.6 : days < 31 ? 0.4 : days < 90 ? 0.2 : 0.1;
  return (1 + Math.log1p(visits) + (bookmarked ? 1 : 0)) * recency;
}

/** The best pages for what was typed: every word must match, and the weakest one decides. */
export function suggest(query: string, links: KnownLinks, now: number, isBlocked: (url: string) => boolean = () => false): Suggestion[] {
  const words = wordsOf(query);
  if (words.length === 0) {
    return [];
  }
  const scored: { readonly page: Page; readonly score: number }[] = [];
  for (const page of pagesOf(links)) {
    const title = fold(page.title);
    const tier = Math.min(...words.map((word) => tierOf(word, page, title)));
    if (tier > 0) {
      const frecency = frecencyOf(page, now);
      // Under 90, so that it only orders pages of the same kind of match.
      scored.push({ page, score: tier + (90 * frecency) / (frecency + 3) });
    }
  }
  scored.sort((a, b) => b.score - a.score || (b.page.last ?? 0) - (a.page.last ?? 0) || a.page.url.localeCompare(b.page.url));
  const found: Suggestion[] = [];
  const seen = new Set<string>();
  for (const { page } of scored) {
    if (found.length === MAX_SUGGESTION_ROWS) {
      break;
    }
    if (!seen.has(page.path) && !isBlocked(page.url)) {
      seen.add(page.path);
      found.push({ url: page.url, title: page.title.replace(UNSEEN, "") });
    }
  }
  return found;
}

/**
 * What the field may fill in after what was typed, when the best suggestion starts with it: the
 * host, or the whole address once a path is typed. Plain ASCII only, or the two would not line up.
 */
export function inlineCompletion(typed: string, suggestions: readonly Suggestion[]): string | null {
  const [first] = suggestions;
  const want = typed.toLowerCase();
  if (first === undefined || !/^[\x21-\x7e]+$/u.test(typed) || want.includes("://") || want.startsWith("www.")) {
    return null;
  }
  const full = shortAddress(new URL(first.url));
  const offered = want.includes("/") ? full : (full.split(/[/?#]/u, 1)[0] ?? "");
  return offered.toLowerCase().startsWith(want) && offered.length > want.length ? offered : null;
}

/** As `ui/css/suggest.css`. */
const ROW_HEIGHT = 48;
const PADDING = 6;
const GAP = 6;
const MIN_WIDTH = 320;
const EDGE = 8;

/** Where the address field is, in the window. */
export interface Field {
  readonly x: number;
  readonly bottom: number;
  readonly width: number;
}

/** Where the list goes, never past the window's edges. `null`: there is nothing to show. */
export function placement({ x, bottom, width }: Field, rows: number, windowWidth: number): { x: number; y: number; width: number; height: number } | null {
  if (rows === 0) {
    return null;
  }
  const left = Math.min(x, Math.max(windowWidth, 0));
  return {
    x: left,
    y: bottom + GAP,
    width: Math.min(Math.max(width, MIN_WIDTH), Math.max(windowWidth - left - EDGE, 1)),
    height: 2 * PADDING + Math.min(rows, MAX_SUGGESTION_ROWS) * ROW_HEIGHT,
  };
}

/** A press on a row and the field's blur, which hides the list, are two messages that can cross. */
const PICK_GRACE_MS = 600;

/** What the list shows. The only addresses a click can load are the ones kept here. */
export class SuggestList {
  private rows: readonly Suggestion[] = [];
  private index: number | null = null;
  private hiddenAt: number | null = null;

  get selected(): number | null {
    return this.index;
  }

  show(rows: readonly Suggestion[]): void {
    this.rows = rows;
    this.index = null;
    this.hiddenAt = null;
  }

  /** `false`: there is no such row, and nothing changed. */
  select(index: number | null): boolean {
    if (this.hiddenAt !== null || this.rows.length === 0 || (index !== null && this.rows[index] === undefined)) {
      return false;
    }
    this.index = index;
    return true;
  }

  hide(now: number): void {
    this.hiddenAt ??= now;
    this.index = null;
  }

  clear(): void {
    this.show([]);
  }

  /** The address of a row, once: the list is then gone. */
  pick(index: number, now: number): string | null {
    const url = this.hiddenAt === null || now - this.hiddenAt <= PICK_GRACE_MS ? this.rows[index]?.url : undefined;
    if (url === undefined) {
      return null;
    }
    this.clear();
    return url;
  }
}
