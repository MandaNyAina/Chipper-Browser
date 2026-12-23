/**
 * The requests of a tab as the model may see them: masked, and cut. What is hidden is learned again
 * before each read: the cookies of the browser, what the page stores, and the headers seen. Best
 * effort, like any mask (`shared/secrets`), and closed on doubt: without these, nothing is given.
 */

import { MAX_PAGE_TEXT_CHARS } from "../../shared/ax-snapshot";
import type { RequestRef } from "../../shared/request";
import { holdsAny, isSecretName, Masker, storedSecrets } from "../../shared/secrets";
import { showsCard } from "../../shared/target";
import { clipText } from "../../shared/text";
import type { Exchange, RequestRecorder } from "./request-recorder";

export interface SeenRequest {
  /** `r12`. */
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly documentUrl: string;
  readonly status: number | null;
  readonly contentType: string | null;
  readonly size: number | null;
}

export interface SeenDetail extends SeenRequest {
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestBody: string | null;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly responseBody: string | null;
  /** What is missing, and why. */
  readonly note: string | null;
}

/** The requests that the pages of a tab sent. All of it is masked, but for `sources`. */
export interface PageNetwork {
  /** Oldest first. */
  list(): Promise<readonly SeenRequest[]>;
  /** `null`: there is no such request, or not any more. */
  detail(id: string): Promise<SeenDetail | null>;
  /** The sites the last list or detail came from: of the documents that sent it, and of those that answered. */
  sources(): readonly string[];
}

export interface CookieSeen {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly httpOnly?: boolean;
}

type Entries = readonly (readonly [name: string, value: string])[];

/** What a document keeps that its requests may hold. */
export interface PageStores {
  readonly meta: Entries;
  readonly local: Entries;
  readonly session: Entries;
  /** False when a part was too large to be read. */
  readonly isComplete: boolean;
}

export interface PageSecrets {
  /** The page's own first, then those of its frames. */
  readonly stores: readonly PageStores[];
  /** What was in the secret fields each time they were looked at. */
  readonly typed: readonly string[];
}

export interface NetworkDeps {
  /** All cookies of the browser: a request may hold one that the page's address does not have. */
  cookies(): Promise<readonly CookieSeen[]>;
  /** Whether the agent may see what is at this address. */
  isAllowed(url: string): boolean;
  pageUrl(): string;
  secrets(): Promise<PageSecrets>;
}

const SECRET = "[secret]";
/** Longest wait for bodies still on their way from the browser. */
const BODIES_MS = 2000;
/** Values learned from what the pages store, at each read. */
const MAX_STORED = 5000;
/** Past these, everything learned is forgotten, with the requests that may hold it. */
const MAX_LEARNED = 30_000;
const MAX_LEARNED_CHARS = 8_000_000;
const MAX_VALUE_CHARS = 2000;
const MAX_NAME_CHARS = 200;
/** Of an address or a header, looked at for what was typed. Well over what is shown. */
const MAX_READ_CHARS = 10_000;
const MAX_HEADERS = 100;
/** Of the headers of a request, or of an answer, in all. */
const MAX_HEADERS_CHARS = 10_000;
const CUT = "… [cut]";

export class RecordedNetwork implements PageNetwork {
  private masker = new Masker();
  private learned = new Set<string>();
  private learnedChars = 0;
  private typed: readonly string[] = [];
  /** Whether all that the pages store was learned at the last read. */
  private knowsStores = true;
  private from: readonly string[] = [];

  constructor(
    private readonly recorder: RequestRecorder,
    private readonly deps: NetworkDeps,
  ) {}

  async list(): Promise<readonly SeenRequest[]> {
    const seen = await this.read(() => true);
    return seen.map((one) => this.masked(one));
  }

  async detail(id: string): Promise<SeenDetail | null> {
    const [one] = await this.read((exchange) => exchange.id === id);
    if (one === undefined) {
      return null;
    }
    const notes = [...one.notes];
    const body = (text: string | null, what: string): string | null => {
      if (text === null) {
        return null;
      }
      if (this.isTyped(text) || showsCard(text)) {
        notes.push(`the ${what} body holds a card number, or what was typed in a secret field: it is not shown`);
        return null;
      }
      const masked = this.masker.mask(text);
      const cut = clipText(masked, MAX_PAGE_TEXT_CHARS);
      if (cut !== masked) {
        notes.push(`the ${what} body is cut`);
      }
      return cut;
    };
    const headers = (all: Readonly<Record<string, string>>, what: string): Record<string, string> => {
      const shown = this.headers(all);
      if (Object.keys(shown).length < Object.keys(all).length) {
        notes.push(`some ${what} headers are left out`);
      }
      return shown;
    };
    if (!this.knowsStores) {
      notes.push("the page stores too much to check all of it: a secret may be shown as it is, do not repeat one");
    }
    return {
      ...this.masked(one),
      requestHeaders: headers(one.requestHeaders, "request"),
      requestBody: body(one.requestBody, "request"),
      responseHeaders: headers(one.responseHeaders, "response"),
      responseBody: body(one.responseBody, "response"),
      note: notes.length === 0 ? null : notes.join("; "),
    };
  }

  sources(): readonly string[] {
    return this.from;
  }

  /** The requests wanted, once all that must be hidden in them is known. */
  private async read(isWanted: (exchange: Exchange) => boolean): Promise<readonly Exchange[]> {
    this.from = [];
    if (this.learned.size > MAX_LEARNED || this.learnedChars > MAX_LEARNED_CHARS) {
      this.masker = new Masker();
      this.learned = new Set();
      this.learnedChars = 0;
      this.recorder.clear();
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.recorder.settled(), new Promise((resolve) => (timer = setTimeout(resolve, BODIES_MS)))]);
    clearTimeout(timer);
    // Taken before the secrets are read: what comes meanwhile could hold one that is not known yet.
    const isAllowed = (url: string): boolean => this.deps.isAllowed(url);
    const seen = this.recorder.exchanges().filter((one) => isAllowed(one.url) && isAllowed(one.documentUrl) && isWanted(one));
    const { stores, typed } = await this.deps.secrets();
    const cookies = await this.deps.cookies();
    this.typed = typed;
    this.learnAll(stores, cookies);
    // Origins are enough to tell an account.
    this.from = [...new Set(seen.flatMap(({ documentUrl, url }) => [documentUrl, url]).map((url) => `${new URL(url).origin}/`))];
    return seen;
  }

  /** The first reference to a value is kept, so the ones that last longest come first. */
  private learnAll(stores: readonly PageStores[], cookies: readonly CookieSeen[]): void {
    const host = URL.canParse(this.deps.pageUrl()) ? new URL(this.deps.pageUrl()).hostname : "";
    stores.forEach(({ meta }, index) => {
      for (const [name, value] of meta) {
        if (isSecretName(name)) {
          this.learn(value, index === 0 ? { ref: "meta", name } : null);
        }
      }
    });
    for (const { name, value, domain = "", httpOnly = true } of cookies) {
      const site = domain.replace(/^\./u, "");
      const isReadable = !httpOnly && site !== "" && (host === site || (domain.startsWith(".") && host.endsWith(`.${site}`)));
      this.learn(value, isReadable ? { ref: "cookie", name } : null);
      for (const leaf of storedSecrets([[name, value]], MAX_STORED).secrets) {
        this.learn(leaf.value, null);
      }
    }
    let left = MAX_STORED;
    this.knowsStores = stores.every(({ isComplete }) => isComplete);
    stores.forEach((store, index) => {
      for (const kind of ["local", "session"] as const) {
        const { secrets, isComplete } = storedSecrets(store[kind], left);
        this.knowsStores &&= isComplete;
        left -= secrets.length;
        for (const { name, value, isWhole } of secrets) {
          this.learn(value, index === 0 && isWhole ? { ref: kind, name } : null);
        }
      }
    });
    for (const { value, ref } of this.recorder.takeSecrets()) {
      this.learn(value, ref);
    }
    for (const value of this.typed) {
      this.learn(value, null);
    }
  }

  private learn(value: string, ref: RequestRef | null): void {
    this.masker.learn(value, ref);
    if (!this.learned.has(value)) {
      this.learned.add(value);
      this.learnedChars += value.length;
    }
  }

  private masked({ id, method, url, documentUrl, status, contentType, size }: Exchange): SeenRequest {
    return {
      id,
      method: this.text(method, MAX_NAME_CHARS),
      url: this.address(url),
      documentUrl: this.address(documentUrl),
      status,
      contentType: contentType === null ? null : this.text(contentType, MAX_NAME_CHARS),
      size,
    };
  }

  private headers(headers: Readonly<Record<string, string>>): Record<string, string> {
    const shown: [string, string][] = [];
    let left = MAX_HEADERS_CHARS;
    for (const [key, value] of Object.entries(headers).slice(0, MAX_HEADERS)) {
      const name = this.text(key, MAX_NAME_CHARS);
      const text = this.text(value);
      // Too short to be learned, it would show.
      const isHidden = /^\[secret(?:: [^\]]*)?\]$/u.test(text);
      const mustHide = isSecretName(key) || key === "cookie" || key === "set-cookie";
      const given = mustHide && !isHidden ? SECRET : text;
      left -= name.length + given.length;
      if (left < 0) {
        break;
      }
      shown.push([name, given]);
    }
    return Object.fromEntries(shown);
  }

  /** Its site is always told: a short text typed in a secret field may be a part of the name. */
  private address(url: string): string {
    const { origin } = new URL(url);
    return this.isTyped(url.slice(origin.length, MAX_READ_CHARS)) ? `${this.masker.mask(origin)}/${SECRET}` : this.maskedText(url, MAX_VALUE_CHARS);
  }

  private text(text: string, max = MAX_VALUE_CHARS): string {
    return this.isTyped(text.slice(0, MAX_READ_CHARS)) ? SECRET : this.maskedText(text, max);
  }

  /** At most `max` characters of the text are looked at, and shown. */
  private maskedText(text: string, max: number): string {
    return text.length > max ? `${this.masker.mask(text, max)}${CUT}` : this.masker.mask(text);
  }

  private isTyped(text: string): boolean {
    return holdsAny(text, this.typed);
  }
}
