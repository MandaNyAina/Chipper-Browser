/**
 * The requests of a tab as the model may see them: masked, and cut. What is hidden is learned again
 * before each read: the cookies of the browser, what the page stores, and the headers seen. Best
 * effort, like any mask (`shared/secrets`), and closed on doubt: without these, nothing is given.
 */

import { MAX_PAGE_TEXT_CHARS } from "../../shared/ax-snapshot";
import { type Write, writeOf } from "../../shared/observed-write";
import type { RequestRef, RequestSpec } from "../../shared/request";
import { hideNamed, hideNamedPairs, holdsAny, isSecretName, Masker, storedSecrets } from "../../shared/secrets";
import { showsCard } from "../../shared/target";
import { clipText } from "../../shared/text";
import { requestTexts } from "../../shared/trace";
import type { Exchange, RequestRecorder } from "./request-recorder";
import type { Answer, Answers, Prepared, RequestSender, SendOptions } from "./request-sender";

export type { Answer, Answers, Prepared, SendOptions } from "./request-sender";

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

export interface ShownText {
  /** `null`: it holds what may not be shown. */
  readonly text: string | null;
  /** Its end was left out here: it is too long. */
  readonly isCut: boolean;
}

/** An answer as the model may see it: masked, and cut. When `text` is `null`, `note` says why. */
export interface ShownAnswer extends ShownText {
  readonly url: string;
  readonly contentType: string;
  /** The values asked for, in the same order. */
  readonly values: readonly ShownText[];
  readonly note: string | null;
  /** False when the page stores too much to know all its secrets: one may be left in the texts. */
  readonly isMaskComplete: boolean;
}

/** The requests that the pages of a tab sent, and ours. What is seen is masked, but for `sources`. */
export interface PageNetwork {
  /** Oldest first. */
  list(): Promise<readonly SeenRequest[]>;
  /** `null`: there is no such request, or not any more. */
  detail(id: string): Promise<SeenDetail | null>;
  /** The sites the last list or detail came from: of the documents that sent it, and of those that answered. */
  sources(): readonly string[];
  /** Looks at a request to send from the page, without sending it. */
  prepare(spec: RequestSpec, answers: Answers): Promise<Prepared>;
  /** Sends what was looked at, once. The answer is not masked: the model gets what `shown` makes of it. */
  send(token: string, options: SendOptions): Promise<Answer>;
  /** `values`: parts of the answer to show with it. */
  shown(answer: Answer, values: readonly string[]): Promise<ShownAnswer>;
  /** Whether one of these texts, about to be written in a file, holds a secret of the page or of the browser. `true` on doubt. */
  holdsSecret(texts: readonly string[]): Promise<boolean>;
  /** Where the requests of the page are now. */
  mark(): number;
  /**
   * The write that the page at `pageUrl` sent after an action done at `at`, from `mark`, as a step to
   * save in its place. It is not sent. `null`: it sent none.
   */
  writeSince(mark: number, at: number, pageUrl: string): Promise<Write | null>;
  /** Before DevTools leaves the tab. `null`: nothing is on its way. No request is sent after. */
  stop(): Promise<void> | null;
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
/** What a click sends, it sends within this time. */
const SENT_WITHIN_MS = 3000;
/** Longest wait for bodies still on their way from the browser. */
const BODIES_MS = 2000;
/** Values learned from what the pages store, at each read. */
const MAX_STORED = 5000;
/** Past these, everything learned is forgotten, with the requests that may hold it. */
const MAX_LEARNED = 30_000;
const MAX_LEARNED_CHARS = 8_000_000;
/** A cookie shorter than this, such as `1`, is no secret whatever it is called. */
const MIN_COOKIE_CHARS = 4;
const MAX_VALUE_CHARS = 2000;
const MAX_NAME_CHARS = 200;
/** Of an address or a header, looked at for what was typed. Well over what is shown. */
const MAX_READ_CHARS = 10_000;
const MAX_HEADERS = 100;
/** Of the headers of a request, or of an answer, in all. */
const MAX_HEADERS_CHARS = 10_000;
const CUT = "… [cut]";
const UNCHECKED = "the page stores too much to check all of it: a secret may be shown as it is, do not repeat one";

export class RecordedNetwork implements PageNetwork {
  private masker = new Masker();
  private learned = new Set<string>();
  private learnedChars = 0;
  private typed: readonly string[] = [];
  /** Whether all that the pages store was learned at the last read. */
  private knowsStores = true;
  /** The values that are secrets by their name, too short ones for the mask among them. */
  private named: ReadonlySet<string> = new Set();
  private from: readonly string[] = [];
  /** Values hidden in a body because of their name: a part asked for by itself has none. */
  private readonly hidden = new Set<string>();

  constructor(
    private readonly recorder: RequestRecorder,
    private readonly deps: NetworkDeps,
    private readonly sender: Pick<RequestSender, "prepare" | "send" | "stop">,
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
    const body = (text: string | null, what: string): string | null => (text === null ? null : this.body(text, what, notes).text);
    const headers = (all: Readonly<Record<string, string>>, what: string): Record<string, string> => {
      const shown = this.headers(all);
      if (Object.keys(shown).length < Object.keys(all).length) {
        notes.push(`some ${what} headers are left out`);
      }
      return shown;
    };
    if (!this.knowsStores) {
      notes.push(UNCHECKED);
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

  prepare(spec: RequestSpec, answers: Answers): Promise<Prepared> {
    return this.sender.prepare(spec, answers, async (value) => {
      await this.learnNow();
      return this.holdsTyped(value) || this.masker.knows(value);
    });
  }

  send(token: string, options: SendOptions): Promise<Answer> {
    return this.sender.send(token, options, (value, ref) => {
      this.learnSent(value, ref);
    });
  }

  async shown({ url, contentType, text, end, isCut }: Answer, values: readonly string[]): Promise<ShownAnswer> {
    // Now: the answer may have changed what the page keeps.
    await this.learnNow();
    const notes = isCut ? ["the answer was too long: its end is missing"] : [];
    if (!this.knowsStores) {
      notes.push(UNCHECKED);
    }
    // Where it stops, a secret may have begun.
    const isPart = end !== "closed" || isCut;
    const isText = !text.includes("\0");
    if (!isText) {
      notes.push("the answer is not text: it is not shown");
    }
    const shown = {
      url: this.address(url),
      contentType: this.text(contentType, MAX_NAME_CHARS),
      ...(isText ? this.body(text, "answer", notes, isPart) : { text: null, isCut: false }),
      values: values.map((value) => (this.hidden.has(value) ? { text: SECRET, isCut: false } : this.body(value, "answer", notes))),
      note: notes.length === 0 ? null : [...new Set(notes)].join("; "),
      isMaskComplete: this.knowsStores,
    };
    // Only now: what is forgotten would have shown.
    this.forgetIfFull();
    return shown;
  }

  async holdsSecret(texts: readonly string[]): Promise<boolean> {
    await this.learnNow();
    return !this.knowsStores || texts.some((text) => this.named.has(text) || this.holdsTyped(text) || this.masker.holds(text) || showsCard(text));
  }

  mark(): number {
    return this.recorder.mark();
  }

  async writeSince(mark: number, at: number, pageUrl: string): Promise<Write | null> {
    await this.bodies();
    await this.learnNow();
    const { origin } = new URL(pageUrl);
    const until = at + SENT_WITHIN_MS;
    const sent = this.recorder.sentSince(mark, origin, until);
    const write = writeOf(sent, {
      at,
      loadedForm: this.recorder.loadedForm(mark, until),
      secrets: {
        refOf: (value) => {
          const known = this.masker.refOf(value);
          // `null` is a secret with no reference: it must not be taken for none.
          const ref = this.holdsTyped(value) || (known === undefined && this.named.has(value)) ? null : known;
          // A header that only the write had would not be there when it is replayed.
          return ref?.ref === "header" && !this.recorder.sentHeaderBefore(mark, origin, ref.name, value) ? null : ref;
        },
        holds: (text) => this.named.has(text) || this.holdsTyped(text) || this.masker.holds(text) || showsCard(text),
      },
    });
    if (write !== null && "request" in write && (!this.knowsStores || (await this.holdsSecret(requestTexts(write.request))))) {
      return { reason: "it may send a secret that cannot be taken again from the page" };
    }
    return write;
  }

  stop(): Promise<void> | null {
    return this.sender.stop();
  }

  /** Waits for the bodies on their way, for a while. */
  private async bodies(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.recorder.settled(), new Promise((resolve) => (timer = setTimeout(resolve, BODIES_MS)))]);
    clearTimeout(timer);
  }

  /** The body of a request or of an answer. What is missing, and why, is added to `notes`. */
  private body(text: string, what: string, notes: string[], isPart = false): ShownText {
    if (this.holdsTyped(text) || showsCard(text)) {
      notes.push(`the ${what} body holds a card number, or what was typed in a secret field: it is not shown`);
      return { text: null, isCut: false };
    }
    const known = isPart ? this.masker.maskPart(text, this.typed) : this.masker.mask(text);
    const masked = hideNamed(known, text, (value) => this.hidden.add(value));
    const cut = clipText(masked, MAX_PAGE_TEXT_CHARS);
    if (cut !== masked) {
      notes.push(`the ${what} body is cut`);
    }
    return { text: cut, isCut: cut !== masked };
  }

  /** Drops all that was recorded and learned. */
  forget(): void {
    this.masker = new Masker();
    this.learned = new Set();
    this.learnedChars = 0;
    this.hidden.clear();
    this.typed = [];
    this.named = new Set();
    this.recorder.clear();
  }

  private forgetIfFull(): void {
    if (this.learned.size > MAX_LEARNED || this.learnedChars > MAX_LEARNED_CHARS) {
      this.forget();
    }
  }

  /** Learns what must be hidden now. Fails when it cannot be known. */
  private async learnNow(): Promise<void> {
    const { stores, typed } = await this.deps.secrets();
    const cookies = await this.deps.cookies();
    this.typed = typed;
    const kept = [
      ...cookies.filter(({ name, httpOnly = true }) => httpOnly || isSecretName(name)).map(({ value }) => value),
      ...stores.flatMap(({ meta, local, session }) => [...meta, ...local, ...session]).filter(([name]) => isSecretName(name)).map(([, value]) => value),
    ];
    this.named = new Set(kept.filter((value) => value.length >= MIN_COOKIE_CHARS));
    this.learnAll(stores, cookies);
  }

  /** The requests wanted, once all that must be hidden in them is known. */
  private async read(isWanted: (exchange: Exchange) => boolean): Promise<readonly Exchange[]> {
    this.from = [];
    this.forgetIfFull();
    await this.bodies();
    // Taken before the secrets are read: what comes meanwhile could hold one that is not known yet.
    const isAllowed = (url: string): boolean => this.deps.isAllowed(url);
    const seen = this.recorder.exchanges().filter((one) => isAllowed(one.url) && isAllowed(one.documentUrl) && isWanted(one));
    await this.learnNow();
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

  /** A value that a request of ours takes to a site. What the model was already shown of an answer is no secret. */
  private learnSent(value: string, ref: RequestRef): void {
    const isShown = ref.ref === "answer" && !this.hidden.has(value) && !this.holdsTyped(value) && !this.masker.holds(value);
    if (value === "" || isShown) {
      return;
    }
    const named = ref.ref === "answer" ? null : ref;
    this.learn(value, named);
    this.masker.learnShort(value, named);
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
    return this.holdsTyped(url.slice(origin.length, MAX_READ_CHARS)) ? `${this.masker.mask(origin)}/${SECRET}` : hideNamedPairs(this.maskedText(url, MAX_VALUE_CHARS));
  }

  private text(text: string, max = MAX_VALUE_CHARS): string {
    return this.holdsTyped(text.slice(0, MAX_READ_CHARS)) ? SECRET : this.maskedText(text, max);
  }

  /** At most `max` characters of the text are looked at, and shown. */
  private maskedText(text: string, max: number): string {
    return text.length > max ? `${this.masker.mask(text, max)}${CUT}` : this.masker.mask(text);
  }

  /** Whether a text holds what was typed in a secret field, however short: the mask may leave it. */
  private holdsTyped(text: string): boolean {
    return holdsAny(text, this.typed);
  }
}
