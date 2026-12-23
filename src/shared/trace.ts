/**
 * What the agent did in one task, as the steps of a library entry. Pure, and in memory only.
 *
 * The steps are replayed without a model in the user's accounts, so they say exactly what happened.
 * Where that cannot be told, the trace is blocked for good, with the first reason: it cannot be
 * saved. A reason never repeats what it is about.
 */

import { escapeTemplate, type LibraryStep, parseEntry } from "./library";
import { holdsCard, isCard, type RowCell } from "./target";

export interface Trace {
  readonly steps: readonly LibraryStep[];
  /**
   * For each step, the cells of the row its element was in, for the user to choose what names the
   * row. Text of the page: never to be saved, but for the cell chosen.
   */
  readonly rowCells: readonly (readonly RowCell[])[];
  /** Why this cannot be saved, for the user. */
  readonly blocked: string | null;
  /** The agent asked the user something, such as to sign in. */
  readonly needsUser: boolean;
}

/** A page and the tab it is in. Tabs are only compared. */
export interface Page {
  readonly tab: object;
  readonly url: string;
}

/** What is known of the tabs of a conversation. It outlives each task. */
export interface TabMemory {
  /**
   * The addresses of the pages that the agent or the user acted on. The address of such a page is
   * not enough to come back to it as it was.
   */
  readonly touched: Set<string>;
  /** Every tab that was in front. */
  readonly tabs: Set<object>;
}

export function newTabMemory(): TabMemory {
  return { touched: new Set(), tabs: new Set() };
}

/** In a set of touched addresses: the page touched is not known, so it may be any. */
const ANYWHERE = "";

const UNCERTAIN = "it may have been done, but the result is unknown.";
const UNDER_WAY = "it has not ended yet.";
const USER_ACTED = "you used the agent's tab yourself.";
const UNDESCRIBED = "its element cannot be told apart from others for sure.";
const LOST = "the page it was done on did not open as asked.";
const TOUCHED = "it continues on a page that was already changed before this task.";
const TAB_CHANGED = "another tab came to the front in a way that cannot be repeated.";
const BACK_TOO_FAR = "it went back to a page that this task did not open.";
const SECRET = "it holds what may be a card number, a key or a session.";
const SENT_REQUEST = "it sent a request, which cannot be saved yet.";
const WAITED = "it waited for a text to stop changing, which cannot be saved yet.";
const RAN_ENTRY = "it ran a saved action or test, which cannot be saved within another one.";
const INVALID = "it cannot be written in a library file.";

/** Words of a parameter's name that say it holds a credential. */
const SECRET_WORDS = /^(?:.* )?(?:(?:id|access|auth|refresh)?tokens?|passw(?:or)?d|pwd|secret|session(?: ?id)?|sid|(?:php|j)sess(?:ion)?id|(?:api|access|private) ?key|auth|authorization|sig|signature|jwt|otp|credentials?|ticket)(?: .*)?$/u;

/** The shapes of common keys: `sk-…`, GitHub, Slack, AWS, Google, Shopify, GitLab, and signed tokens (JWT). */
export const KEY =
  /(?<![\p{L}\p{N}])(?:[spr]k[-_](?=[\w-]*\d)[\w-]{16,}|gh[a-z]_\w{20,}|github_pat_\w{20,}|xox[a-z]-[\w-]{10,}|A[KS]IA[A-Z\d]{16}|AIza[\w-]{30,}|shp[a-z]{2}_\w{20,}|glpat-[\w-]{16,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,})/u;

/** The start of one of them, at the end of a text that is cut. */
export const KEY_START =
  /(?<![\p{L}\p{N}])(?:[spr]k[-_][\w-]*|gh[a-z]_\w*|github_pat_\w*|xox[a-z]-[\w-]*|A[KS]IA[A-Z\d]*|AIza[\w-]*|shp[a-z]{2}_\w*|glpat-[\w-]*|eyJ[\w-]*(?:\.[\w-]*)*)$/u;

function addressOf(url: string): string {
  return url.split("#", 1)[0] ?? "";
}

export function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // One broken escape must not hide the others.
    return text.replace(/%([0-7][0-9a-f])/giu, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/** Every string in a step, its element's included, each as it is. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(stringsOf) : [];
}

/** Whether a text holds what may be a card number or a key. */
export function holdsSecret(text: string): boolean {
  return [text, decoded(text)].some((one) => KEY.test(one) || holdsCard(one));
}

/**
 * Whether an address holds a key, or a card number as a whole value. Not any digits in it: one long
 * id in ten passes the check of a card, and most sites have such ids in their paths.
 */
function holdsSecretValue({ href, search, hash }: URL): boolean {
  // `?4111…` alone is a name to the parser. `#/pay?n=4111…` has values too.
  const values = [...new URLSearchParams(search)].flat().concat(hash.split(/[?#]/u).flatMap((part) => [...new URLSearchParams(part).values()]));
  return [href, decoded(href)].some((text) => KEY.test(text)) || values.some(isCard);
}

/** Whether an address holds a credential, by the names of its parameters. */
export function holdsCredential(url: URL): boolean {
  // `#/path?token=x` and `/path;jsessionid=x` too.
  const names = [url.pathname, url.search, url.hash]
    .flatMap((part) => part.split(/[?#&;/]/u))
    .filter((part) => part.includes("="))
    .map((part) => decoded(part.slice(0, part.indexOf("="))));
  const isSignIn = names.includes("code") && names.includes("state");
  return (
    isSignIn ||
    names.some((name) => {
      const words = name.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
      return words === "key" || SECRET_WORDS.test(words);
    })
  );
}

/** The step as a library file holds it: its texts escaped. Its target is already as it must be. */
function written(step: LibraryStep): LibraryStep | { readonly reason: string } {
  let result = step;
  if (step.do === "open") {
    if (!URL.canParse(step.url)) {
      return { reason: INVALID };
    }
    const url = new URL(step.url);
    if (holdsCredential(url) || url.username !== "" || url.password !== "" || holdsSecretValue(url)) {
      return { reason: SECRET };
    }
    result = { ...step, url: escapeTemplate(url.href) };
  } else if (step.do === "type" || step.do === "expect") {
    result = { ...step, text: escapeTemplate(step.text) };
  } else if (step.do === "select") {
    result = { ...step, value: escapeTemplate(step.value) };
  }
  // An address was checked above, in its own way.
  if (step.do !== "open" && stringsOf(step).some(holdsSecret)) {
    return { reason: SECRET };
  }
  try {
    parseEntry({ version: 1, name: "check", kind: "action", description: "", params: [], needsUser: false, steps: [result] });
  } catch {
    return { reason: INVALID };
  }
  return result;
}

/** Records one task. Only what succeeded is added. */
export class TraceRecorder {
  private readonly steps: LibraryStep[] = [];
  private readonly cells: (readonly RowCell[])[] = [];
  private reason: string | null = null;
  private needsUser = false;
  /** An action was sent and has not ended. */
  private acting = false;
  private readonly touchedBefore: ReadonlySet<string>;
  /** The tab in front, as last seen. */
  private front: object | null = null;
  /** Another tab came to the front, and nothing says that it does in a replay. */
  private hasStrayed = false;
  /** Addresses that a replay has been to as well, in the tab in front. */
  private readonly seen = new Set<string>();
  /** A page may be loading, or be there, that no step opens. */
  private isLost = false;

  constructor(private readonly memory: TabMemory = newTabMemory()) {
    this.touchedBefore = new Set(memory.touched);
  }

  get isBlocked(): boolean {
    return this.reason !== null;
  }

  get isActing(): boolean {
    return this.acting;
  }

  trace(): Trace {
    const blocked = this.reason ?? (this.acting ? this.told(UNDER_WAY) : null);
    return structuredClone({ steps: this.steps, rowCells: this.cells, blocked, needsUser: this.needsUser });
  }

  /** An action is about to be sent. One of `add`, `failed`, `uncertain` and `lost` tells its end. */
  begin(): void {
    this.acting = true;
  }

  /** It was not done. */
  failed(): void {
    this.acting = false;
  }

  uncertain(): void {
    this.acting = false;
    this.block(UNCERTAIN);
  }

  /** An address, or the page before, did not open: which page is there, or will be, is not known. */
  lost(): void {
    this.acting = false;
    this.isLost = true;
  }

  /** The page of the agent's tab, between two steps. */
  see({ tab, url }: Page): void {
    this.turnTo(tab);
    if (!this.isLost) {
      this.seen.add(url);
    }
  }

  /** Something was done on the page at `url` that its address does not tell. */
  touch(url: string): void {
    this.memory.touched.add(addressOf(url));
  }

  askedUser(): void {
    this.needsUser = true;
  }

  /** An entry of the library is about to be replayed: what it does is not recorded here. */
  ranEntry(): void {
    this.block(RAN_ENTRY);
  }

  /** Without it, what is saved would not do what the task did. */
  sentRequest(): void {
    this.block(SENT_REQUEST);
  }

  /** A read that waited for its text: a replay would read it too early. */
  waitedForText(): void {
    this.block(WAITED);
  }

  /** `url`: the page the user acted on, `null` when it is not known. */
  userActed(url: string | null, wasAsked: boolean): void {
    this.memory.touched.add(url === null ? ANYWHERE : addressOf(url));
    if (!wasAsked) {
      this.block(USER_ACTED);
    }
  }

  /**
   * Adds a step that was done on `page`; for an `open`, the page it opened. `null`: the step was
   * done on an element that cannot be described. `after` is where a `back` led.
   */
  add(step: LibraryStep | null, page: Page, cells: readonly RowCell[] = [], after: Page = page): void {
    this.acting = false;
    if (step?.do === "open") {
      this.memory.touched.delete(addressOf(page.url));
    }
    if (this.isBlocked) {
      return;
    }
    this.turnTo(page.tab);
    if (step?.do === "open") {
      if (this.isLost || this.steps.length === 0) {
        this.seen.clear();
      }
      this.isLost = false;
      this.hasStrayed = false;
    } else if (!this.isPlaceKnown(page)) {
      return;
    }
    if (step?.do !== "back") {
      this.seen.add(page.url);
    } else if (!this.seen.has(after.url)) {
      this.block(BACK_TOO_FAR);
      return;
    }
    if (step === null) {
      this.block(UNDESCRIBED);
      return;
    }
    this.push(step.do === "read" ? { ...step, as: this.unusedName(step.as) } : step, cells);
  }

  /** Whether a replay is on `page` too when it comes to the next step. Else the trace is blocked. */
  private isPlaceKnown(page: Page): boolean {
    if (this.isLost) {
      this.block(LOST);
    } else if (this.steps.length === 0) {
      if (this.touchedBefore.has(ANYWHERE) || this.touchedBefore.has(addressOf(page.url))) {
        this.block(TOUCHED);
      } else {
        this.seen.clear();
        this.push({ do: "open", url: page.url }, []);
      }
    } else if (this.hasStrayed) {
      this.block(TAB_CHANGED);
    }
    return !this.isBlocked;
  }

  /** `tab` is in front. Its history is its own. */
  private turnTo(tab: object): void {
    if (tab === this.front) {
      return;
    }
    const last = this.steps.at(-1)?.do;
    // A click opens the same popup again. Who closed one, the page or the user, is not known.
    this.hasStrayed ||= last !== undefined && (this.memory.tabs.has(tab) || (last !== "click" && last !== "press"));
    this.front = tab;
    this.memory.tabs.add(tab);
    this.seen.clear();
  }

  private push(step: LibraryStep, cells: readonly RowCell[]): void {
    const result = written(step);
    if ("reason" in result) {
      this.block(result.reason);
      return;
    }
    this.steps.push(result);
    this.cells.push(cells);
  }

  /** Two reads under one name would leave only the last. */
  private unusedName(name: string): string {
    const used = new Set(this.steps.flatMap((step) => (step.do === "read" ? [step.as] : [])));
    let result = name;
    for (let count = 2; used.has(result); count++) {
      result = `${name} (${String(count)})`;
    }
    return result;
  }

  private told(reason: string): string {
    return `Step ${String(this.steps.length + 1)}: ${reason}`;
  }

  private block(reason: string): void {
    this.reason ??= this.told(reason);
  }
}
