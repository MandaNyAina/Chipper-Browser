/**
 * Hides secrets in what the agent is given: the values learned from the page (cookies, storage,
 * headers), however they are escaped, and what looks like a secret. Best effort: a page can always
 * write a secret in a way that is not known here.
 */

import type { RequestRef } from "./request";
import { holdsCard } from "./target";
import { decoded } from "./text";
import { KEY, KEY_START } from "./trace";

/** A shorter value is too common a text to be hidden everywhere. */
const MIN_CHARS = 8;
/** Shorter still, it is not hidden at all: `fr` or `1` would hide a part of every answer. */
const MIN_SHORT_CHARS = 4;
/** Next to one of these, a short value is a part of something else. */
const TOKEN_CHAR = /[\p{L}\p{N}_-]/u;
const MIN_RANDOM_CHARS = 24;
/** What is compared at each place of a text. Past it, a value is followed only where it began. */
const HEAD_CHARS = 256;
/** No common key is so long, and reading one takes time that grows with the square of its length. */
const MAX_KEY_CHARS = 1024;
/** JSON in JSON in an address. */
const MAX_ESCAPES = 3;
const MAX_NAME_CHARS = 200;
/** At the end of a text that is cut: a card number may have begun. */
const CARD_START = /\d(?:[ -]?\d){7,}[ -]?$/u;
/**
 * Work for each character of a text, and for any text. Stored addresses, which all start alike, take
 * far less. Past it the whole text is hidden: a page must not hold the browser, nor get past the mask.
 */
const WORK_PER_CHAR = 400;
const MIN_WORK = 100_000;
/** Read past the end of what is shown: more than the head of a secret takes, escaped three times. */
const AHEAD_CHARS = 8192;

/** Of an address, of JSON and scripts, and of HTML. */
const ESCAPE = /(?:%[\da-f]{2})+|\\(?:u[\da-f]{4}|x[\da-f]{2}|["'\\/bfnrt])|&(?:#\d{1,8}|#x[\da-f]{1,8}|amp|quot|apos|lt|gt);/giu;
/** At the end of a text, an escape that is cut. */
const PART_OF_ESCAPE = /(?:%[\da-f]?|\\(?:u[\da-f]{0,3}|x[\da-f]?)?|&(?:#x?[\da-f]{0,8}|[a-z]{0,4}))$/iu;
const CONTROLS: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
/** An ordinary id of a database, bare or as in `order_<id>`. */
const DATABASE_ID = /^(?:[A-Za-z]+[_-])*[\da-f]{24}$/u;
const UUID = /(?<![A-Za-z\d])[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?![A-Za-z\d])/giu;

interface Secret {
  ref: RequestRef | null;
}

/** Work left for one text, in characters compared. */
interface Budget {
  left: number;
}

/** The needles with the same first {@link MIN_CHARS} characters. */
interface Bucket {
  /** By their first {@link HEAD_CHARS} characters, or by all of them. */
  readonly byHead: Map<string, Needle[]>;
  /** The lengths of these heads, longest first: each is looked up once, however many needles have it. */
  lengths: readonly number[];
}

/** A way a secret is written. */
interface Needle {
  readonly text: string;
  readonly secret: Secret;
  /** Base64 without its padding. */
  readonly isBase64: boolean;
}

interface Span {
  readonly start: number;
  readonly end: number;
  /** Set when the span is this whole secret. */
  readonly secret: Secret | null;
}

/** A text with its escapes read. `starts` and `ends` say where each of its units was in the first one. */
interface View {
  readonly text: string;
  readonly starts: readonly number[] | null;
  readonly ends: readonly number[] | null;
}

/** The characters of a run of `%xx`, each with how many escapes it took. A byte that is no text stands alone. */
function percentChars(run: string): { readonly char: string; readonly count: number }[] {
  const bytes = Buffer.from(run.replaceAll("%", ""), "hex");
  const chars: { char: string; count: number }[] = [];
  for (let at = 0; at < bytes.length; ) {
    const lead = bytes[at] ?? 0;
    const count = lead < 0xc2 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    const char = lead < 0x80 ? String.fromCharCode(lead) : bytes.toString("utf8", at, at + count);
    const isText = !char.includes("\ufffd");
    chars.push(isText ? { char, count } : { char: String.fromCharCode(lead), count: 1 });
    at += isText ? count : 1;
  }
  return chars;
}

/** Names of headers, meta tags and stored entries that hold a secret. `:authority` and `keywords` do not. */
const SECRET_NAME = /token|csrf|xsrf|key(?!word|board)|secret|session|jwt|passw|credential|authoriz|(?:^|[^a-z])auth(?:$|[^a-z])/iu;

export function isSecretName(name: string): boolean {
  return !name.startsWith(":") && SECRET_NAME.test(name);
}

const HIDDEN_BY_NAME = "[secret]";
/** A string of JSON, perhaps without its end: the text may be a part. */
const STRING = String.raw`"(?:[^"\\]|\\.)*(?:"|$)`;
/** `"name":"value"`, or `"name":["value", "value"]`. */
const NAMED_STRINGS = new RegExp(String.raw`"((?:[^"\\]|\\.)*)"(\s*:\s*)(${STRING}|\[\s*(?:${STRING}\s*,?\s*)*\]?)`, "g");
/** `name=value` pairs, as in a query or a form. */
const PAIR = /(^|[?&#])([^=&#?]*)=([^&#]*)/g;
const FORM_SHAPE = /^[^\s=&<{["]*=[^\s<>]*$/;

/** Whether a value shown under `name` is to be hidden. One that the mask already replaced stays: it tells a reference. */
const hidesValue = (name: string, value: string): boolean => value !== "" && !value.startsWith("[secret") && isSecretName(name);

/** The pairs of a query or a form, without the values of those named as secrets. */
export function hideNamedPairs(text: string, hidden?: (value: string) => void): string {
  return text.replace(PAIR, (pair, before: string, name: string, value: string) => {
    if (!hidesValue(decoded(name), value)) {
      return pair;
    }
    hidden?.(decoded(value));
    return `${before}${name}=${HIDDEN_BY_NAME}`;
  });
}

/** A text that is JSON, or starts as one that was cut. */
const HOLDS_JSON = /^\s*(?:\{|\[\s*[{["])/u;
/** A multipart body: its first line is the boundary. */
const MULTIPART = /^--[^\r\n]+\r?\nContent-Disposition:/iu;
const PART = /^(\r?\n)([\s\S]*?\r?\n\r?\n)([\s\S]*?)((?:\r?\n)?)$/u;
/** JSON in a string in JSON: past this it is not looked into. */
const MAX_NESTING = 5;

/**
 * A JSON, form or multipart body as it may be shown: what is under the name of a secret is hidden,
 * however short, also in a JSON that a string or a part holds. The mask cannot do it, as it only
 * knows values long enough to be told from other text. `original` is the body before it was masked:
 * it tells what the body is.
 */
export function hideNamed(text: string, original: string, hidden: (value: string) => void, depth = 0): string {
  if (MULTIPART.test(original)) {
    return hideParts(text, hidden, depth);
  }
  if (FORM_SHAPE.test(original)) {
    return hideNamedPairs(text, hidden).replace(PAIR, (pair, before: string, name: string, value: string) => {
      const inside = decoded(value.replaceAll("+", " "));
      const shown = hideInside(inside, hidden, depth);
      return shown === inside ? pair : `${before}${name}=${shown}`;
    });
  }
  const named = text.replace(NAMED_STRINGS, (whole, name: string, colon: string, value: string) => {
    if (!isSecretName(name)) {
      return whole;
    }
    const shown = value.replace(new RegExp(STRING, "g"), (quoted) => {
      const end = quoted.length > 1 && quoted.endsWith('"') ? '"' : "";
      const inside = quoted.slice(1, quoted.length - end.length);
      if (!hidesValue(name, inside)) {
        return quoted;
      }
      hidden(jsonString(inside));
      return `"${HIDDEN_BY_NAME}${end}`;
    });
    return `"${name}"${colon}${shown}`;
  });
  return named.replace(new RegExp(STRING, "g"), (quoted) => {
    const isWhole = quoted.length > 1 && quoted.endsWith('"');
    const written = quoted.slice(1, isWhole ? -1 : undefined);
    // One that was cut cannot be parsed: its quotes and backslashes are read all the same.
    const inside = isWhole ? jsonString(written) : written.replace(/\\(["\\/])/gu, "$1");
    const shown = hideInside(inside, hidden, depth);
    return shown === inside ? quoted : JSON.stringify(shown).slice(0, isWhole ? undefined : -1);
  });
}

/** A value that may be a JSON of its own. */
function hideInside(value: string, hidden: (value: string) => void, depth: number): string {
  return depth < MAX_NESTING && HOLDS_JSON.test(value) ? hideNamed(value, value, hidden, depth + 1) : value;
}

/** The parts of a multipart body, each hidden whole when its name says so. The last may be cut. */
function hideParts(text: string, hidden: (value: string) => void, depth: number): string {
  const [boundary = ""] = text.split(/\r?\n/u, 1);
  return text
    .split(boundary)
    .map((part) => {
      const found = PART.exec(part);
      if (found === null) {
        return part;
      }
      const [, start = "", head = "", value = "", end = ""] = found;
      const name = /\bname="?([^";\r\n]*)/iu.exec(head)?.[1] ?? "";
      if (hidesValue(name, value)) {
        hidden(value);
        return `${start}${head}${HIDDEN_BY_NAME}${end}`;
      }
      return `${start}${head}${hideInside(value, hidden, depth)}${end}`;
    })
    .join(boundary);
}

function jsonString(inside: string): string {
  try {
    return JSON.parse(`"${inside}"`) as string;
  } catch {
    return inside;
  }
}

/** The values in a `cookie` or a `set-cookie` header, each by itself. */
export function cookieValues(header: "cookie" | "set-cookie", text: string): string[] {
  // DevTools puts each `set-cookie` on a line.
  const pairs = header === "cookie" ? text.split(";") : text.split("\n").map((line) => line.split(";", 1)[0] ?? "");
  return pairs.map((pair) => pair.slice(pair.indexOf("=") + 1).trim().replace(/^"(.*)"$/u, "$1")).filter((value) => value !== "");
}

/** The object, list or string that a text is as JSON, encoded or not. */
function jsonIn(text: string): object | string | null {
  const json = /^\s*[{["]/u.test(text) ? text : /^%(?:7b|5b|22)/iu.test(text) ? decoded(text) : null;
  try {
    const value: unknown = json === null ? null : JSON.parse(json);
    return typeof value === "object" || typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Leaves looked at in all entries. */
const MAX_LEAVES = 50_000;

export interface StoredSecret {
  /** Of the entry. */
  readonly name: string;
  readonly value: string;
  /** Whether it is all of the entry, so that the name of the entry stands for it. */
  readonly isWhole: boolean;
}

/**
 * What to hide of the entries a page stores: a plain value whole, the leaves of a JSON one. At most
 * `max`, those named as secrets first: a page may keep all its articles there.
 */
export function storedSecrets(
  entries: readonly (readonly [name: string, text: string])[],
  max: number,
): { readonly secrets: StoredSecret[]; /** False when some were left out. */ readonly isComplete: boolean } {
  const named: StoredSecret[] = [];
  const others: StoredSecret[] = [];
  let count = 0;
  let isComplete = true;
  // The small entries first: a token is not in the largest one.
  for (const [name, text] of [...entries].sort(([, a], [, b]) => a.length - b.length)) {
    const stack: { readonly value: unknown; readonly isNamed: boolean; readonly isWhole: boolean }[] = [{ value: text, isNamed: isSecretName(name), isWhole: true }];
    for (let item = stack.pop(); item !== undefined && count < MAX_LEAVES; item = stack.pop()) {
      const { value, isNamed, isWhole } = item;
      const inside = typeof value === "string" ? jsonIn(value) : typeof value === "object" ? value : null;
      if (typeof inside === "string") {
        // Without its quotes, as the page sends it.
        stack.push({ value: inside, isNamed, isWhole: false });
        continue;
      }
      if (inside !== null) {
        for (const [key, child] of Object.entries(inside)) {
          stack.push({ value: child, isNamed: isNamed || isSecretName(key), isWhole: false });
        }
        continue;
      }
      count++;
      const leaf = typeof value === "string" || typeof value === "number" ? String(value) : "";
      if (leaf.length >= MIN_CHARS) {
        (isNamed ? named : others).push({ name, value: leaf, isWhole });
      }
    }
    isComplete &&= count < MAX_LEAVES;
  }
  const secrets = [...named, ...others];
  return { secrets: secrets.slice(0, Math.max(0, max)), isComplete: isComplete && secrets.length <= max };
}

/** Whether a text holds one of `values`, however it is escaped. For values too short to be masked. */
export function holdsAny(text: string, values: readonly string[]): boolean {
  if (values.length === 0) {
    return false;
  }
  // A form writes `+` for a space.
  const wanted = [...new Set(values.flatMap((value) => [value, value.replaceAll(" ", "+")]))];
  let view: View | null = { text, starts: null, ends: null };
  for (let level = 0; view !== null && level <= MAX_ESCAPES; level++) {
    const { text: read }: View = view;
    if (wanted.some((value) => read.includes(value))) {
      return true;
    }
    view = unescaped(view);
  }
  return false;
}

/** What an escape other than `%xx` stands for. */
function escapedChar(escape: string): string {
  if (escape.startsWith("\\")) {
    const code = escape.slice(1);
    return code.length > 1 ? String.fromCharCode(parseInt(code.slice(1), 16)) : (CONTROLS[code] ?? code);
  }
  const name = escape.slice(1, -1).toLowerCase();
  if (!name.startsWith("#")) {
    return ENTITIES[name] ?? escape;
  }
  const code = name.startsWith("#x") ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
}

/** The view with one level of escapes read. `null`: it has none. */
function unescaped(view: View): View | null {
  const { text } = view;
  const parts: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const add = (part: string, start: number, end: number): void => {
    parts.push(part);
    // One entry for each half of a character that has two.
    starts.push(...Array<number>(part.length).fill(view.starts?.[start] ?? start));
    ends.push(...Array<number>(part.length).fill(view.ends?.[end - 1] ?? end));
  };
  const copy = (from: number, to: number): void => {
    parts.push(text.slice(from, to));
    for (let at = from; at < to; at++) {
      starts.push(view.starts?.[at] ?? at);
      ends.push(view.ends?.[at] ?? at + 1);
    }
  };
  let end = 0;
  for (const { 0: escape, index } of text.matchAll(ESCAPE)) {
    copy(end, index);
    end = index + escape.length;
    if (escape.startsWith("%")) {
      let at = index;
      for (const { char, count } of percentChars(escape)) {
        add(char, at, at + 3 * count);
        at += 3 * count;
      }
    } else {
      add(escapedChar(escape), index, end);
    }
  }
  if (end === 0) {
    return null;
  }
  copy(end, text.length);
  return { text: parts.join(""), starts, ends };
}

function isMixed(text: string): boolean {
  return /[A-Za-z]/u.test(text) && /\d/u.test(text);
}

/** Where a text holds a common key or a card number. */
function* keySpans(text: string): Generator<Span> {
  for (const { 0: run, index } of text.matchAll(/[\w-]+(?:\.[\w-]+)*/gu)) {
    const start = run.length > MAX_KEY_CHARS ? 0 : (KEY.exec(run)?.index ?? -1);
    if (start !== -1) {
      // To the end of the run: the signature of a signed token too.
      yield { start: index + start, end: index + run.length, secret: null };
    }
  }
  for (const { 0: run, index } of text.matchAll(/\d(?:[ -]?\d){12,}/gu)) {
    if (holdsCard(run)) {
      yield { start: index, end: index + run.length, secret: null };
    }
  }
}

/** Where a text looks random. A UUID and the id of a database do too, but are ordinary ids. */
function* randomSpans(text: string): Generator<Span> {
  for (const { 0: run, index } of text.matchAll(/[\w-]{24,}/gu)) {
    if (DATABASE_ID.test(run)) {
      continue;
    }
    let start = 0;
    for (const { index: end, length } of [...Array.from(run.matchAll(UUID), (match) => ({ index: match.index, length: match[0].length })), { index: run.length, length: 0 }]) {
      if (end - start >= MIN_RANDOM_CHARS && isMixed(run.slice(start, end))) {
        yield { start: index + start, end: index + end, secret: null };
      }
      start = end + length;
    }
  }
  // Base64, which `+` and `/` cut in short runs. Neither a path nor words joined by `+`.
  for (const { 0: run, index } of text.matchAll(/[A-Za-z\d+/]{22,}={0,2}/gu)) {
    const looksEncoded = /[+=]/u.test(run) && /[a-z]/u.test(run) && /[A-Z]/u.test(run);
    if (run.length >= MIN_RANDOM_CHARS && looksEncoded && run.split(/[+/=]/u).some((part) => part.length >= 8 && isMixed(part))) {
      yield { start: index, end: index + run.length, secret: null };
    }
  }
}

export class Masker {
  private readonly secrets = new Map<string, Secret>();
  /** By their first characters, so that a text is read once however many there are. */
  private readonly needles = new Map<string, Bucket>();
  /** What is shown for each secret, until another one is learned. */
  private readonly labels = new Map<Secret, string>();
  /** Values too short to be hidden everywhere: only where they stand alone. */
  private readonly short = new Map<string, Secret>();

  /** `ref`: how a request can name this value. The first one given is kept. */
  learn(value: string, ref: RequestRef | null): void {
    const plain = value.trim();
    if (plain.length < MIN_CHARS) {
      return;
    }
    const known = this.secrets.get(plain);
    if (known !== undefined) {
      known.ref ??= ref;
      this.labels.delete(known);
      return;
    }
    this.labels.clear();
    const secret: Secret = { ref };
    this.secrets.set(plain, secret);
    // A cookie is often kept encoded, and sent decoded in a header.
    for (const form of new Set([plain, decoded(plain)])) {
      const bytes = Buffer.from(form);
      for (const text of new Set([form, form.replaceAll(" ", "+")])) {
        this.addNeedle({ text, secret, isBase64: false });
      }
      const encoded = bytes.toString("base64url");
      for (const text of new Set([encoded, encoded.replaceAll("-", "+").replaceAll("_", "/")])) {
        this.addNeedle({ text, secret, isBase64: true });
      }
    }
    // The token of `Bearer <token>` is a secret of its own, and not what the reference gives.
    const token = /^(?:basic|bearer|token)\s+(\S+)$/iu.exec(plain)?.[1];
    if (token !== undefined) {
      this.learn(token, null);
    }
  }

  /**
   * Learns a value that `learn` leaves out as too short, but known to be a secret. It is hidden where
   * it is a whole field or word, not within another one. One of 3 characters or less is not learned.
   */
  learnShort(value: string, ref: RequestRef | null): void {
    const plain = value.trim();
    if (plain.length < MIN_SHORT_CHARS || plain.length >= MIN_CHARS) {
      return;
    }
    this.labels.clear();
    const secret = this.short.get(plain) ?? { ref };
    secret.ref ??= ref;
    for (const form of [plain, decoded(plain)].flatMap((one) => [one, one.replaceAll(" ", "+")])) {
      if (form.length >= MIN_SHORT_CHARS) {
        this.short.set(form, secret);
      }
    }
  }

  /**
   * With `until`, only what starts before it is given, and little more is read: a secret that goes
   * past it is hidden, not cut.
   */
  mask(text: string, until = text.length): string {
    let result = "";
    let end = 0;
    for (const span of this.spans(text.slice(0, until + AHEAD_CHARS))) {
      if (span.start >= until) {
        break;
      }
      result += text.slice(end, span.start) + this.shown(span.secret);
      end = span.end;
    }
    return result + text.slice(end, Math.max(end, until));
  }

  /**
   * A text whose end is missing: what may be the start of a secret there is hidden too. `others` are
   * values that are not learned, being too short.
   */
  maskPart(text: string, others: readonly string[]): string {
    let result = "";
    let end = 0;
    for (const span of this.spans(text, others)) {
      result += text.slice(end, span.start) + this.shown(span.secret);
      end = span.end;
    }
    return result + text.slice(end);
  }

  /** For a value that is one of the secrets learned: how a request can name it. `undefined`: it is none of them. */
  refOf(value: string): RequestRef | null | undefined {
    return (this.secrets.get(value) ?? this.short.get(value))?.ref;
  }

  /** Whether `mask` would hide something. */
  holds(text: string): boolean {
    return this.spans(text).length > 0;
  }

  /** Whether a text holds a value that was learned, however it is escaped. What only looks like a secret does not count. */
  knows(text: string): boolean {
    const budget: Budget = { left: MIN_WORK + WORK_PER_CHAR * text.length };
    let view: View | null = { text, starts: null, ends: null };
    for (let level = 0; view !== null && level <= MAX_ESCAPES; level++) {
      if (!this.knownSpans(view.text, budget).next().done || !this.shortSpans(view.text).next().done || budget.left < 0) {
        return true;
      }
      view = unescaped(view);
    }
    return false;
  }

  private addNeedle(needle: Needle): void {
    if (needle.text.length < MIN_CHARS) {
      return;
    }
    const key = needle.text.slice(0, MIN_CHARS);
    const head = needle.text.slice(0, HEAD_CHARS);
    const bucket: Bucket = this.needles.get(key) ?? { byHead: new Map(), lengths: [] };
    this.needles.set(key, bucket);
    const alike = bucket.byHead.get(head);
    if (alike === undefined) {
      bucket.byHead.set(head, [needle]);
    } else {
      alike.push(needle);
    }
    if (!bucket.lengths.includes(head.length)) {
      bucket.lengths = [...bucket.lengths, head.length].sort((a, b) => b - a);
    }
  }

  /** What to hide, in order. Those that overlap are one, so that no end of a secret is left. */
  private spans(text: string, others: readonly string[] | null = null): Span[] {
    const found: Span[] = [];
    const budget: Budget = { left: MIN_WORK + WORK_PER_CHAR * text.length };
    let view: View | null = { text, starts: null, ends: null };
    for (let level = 0; view !== null && level <= MAX_ESCAPES; level++) {
      const { starts, ends }: View = view;
      // The end of an escape is no part of the text after it: `%2F<id>` is an id. The next view reads both.
      const plain = level < MAX_ESCAPES ? view.text.replace(ESCAPE, (escape) => " ".repeat(escape.length)) : view.text;
      for (const search of [this.knownSpans(view.text, budget), this.shortSpans(view.text), keySpans(view.text), randomSpans(plain)]) {
        for (const { start, end, secret } of search) {
          found.push({ start: starts?.[start] ?? start, end: ends?.[end - 1] ?? end, secret });
        }
      }
      const begun = others === null ? null : this.begunAt(view.text, [...others, ...this.short.keys()], budget);
      if (begun !== null) {
        found.push({ start: starts?.[begun] ?? begun, end: text.length, secret: null });
      }
      if (budget.left < 0) {
        return [{ start: 0, end: text.length, secret: null }];
      }
      view = unescaped(view);
    }
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: Span[] = [];
    for (const span of found) {
      const last = merged.at(-1);
      if (last === undefined || span.start >= last.end) {
        merged.push(span);
      } else if (span.end > last.end) {
        // More than one secret: a reference to either would give another value than what was here.
        merged[merged.length - 1] = { start: last.start, end: span.end, secret: null };
      } else if (span.start === last.start && span.end === last.end && (last.secret?.ref ?? null) === null) {
        merged[merged.length - 1] = { ...last, secret: span.secret ?? last.secret };
      }
    }
    return merged;
  }

  /** Where a text ends with the start of a secret, or with one and a part of an escape. `null`: it does not. */
  private begunAt(text: string, others: readonly string[], budget: Budget): number | null {
    const whole = text.replace(PART_OF_ESCAPE, "");
    let first: number | null = null;
    for (const read of new Set([text, whole])) {
      // The bytes of a character that is not complete are read each by itself.
      const bytes = /[\u0080-\u00f4]{0,3}$/u.exec(read)?.[0].length ?? 0;
      for (let left = 0; left <= bytes; left++) {
        const at = this.startAt(read.slice(0, read.length - left), others, budget);
        first = at === null ? first : Math.min(at, first ?? at);
      }
      // A longer run is hidden by `keySpans`, and is no card number.
      const from = Math.max(0, read.length - MAX_KEY_CHARS);
      const end = read.slice(from);
      for (const at of [CARD_START.exec(end)?.index, KEY_START.exec(end)?.index]) {
        first = at === undefined ? first : Math.min(from + at, first ?? from + at);
      }
    }
    return first;
  }

  /** The longest end of a text that a secret starts with. From {@link HEAD_CHARS} on, `knownSpans` finds it. */
  private startAt(text: string, others: readonly string[], budget: Budget): number | null {
    for (let at = Math.max(0, text.length - HEAD_CHARS); at < text.length && budget.left >= 0; at++) {
      const end = text.slice(at);
      const bucket = this.needles.get(end.slice(0, MIN_CHARS));
      const heads = end.length < MIN_CHARS ? this.needles.keys() : (bucket?.byHead.keys() ?? []);
      for (const head of [others, heads].flatMap((texts) => [...texts])) {
        budget.left -= 1;
        if (head.startsWith(end)) {
          return at;
        }
      }
    }
    return null;
  }

  /** Where a short value stands alone. */
  private *shortSpans(text: string): Generator<Span> {
    const joins = (at: number): boolean => TOKEN_CHAR.test(text[at - 1] ?? "") && TOKEN_CHAR.test(text[at] ?? "");
    for (const [value, secret] of this.short) {
      for (let start = text.indexOf(value); start !== -1; start = text.indexOf(value, start + 1)) {
        const end = start + value.length;
        if (!joins(start) && !joins(end)) {
          yield { start, end, secret };
        }
      }
    }
  }

  /** Ends early once the budget is spent. */
  private *knownSpans(text: string, budget: Budget): Generator<Span> {
    if (this.needles.size === 0) {
      return;
    }
    for (let start = 0; start + MIN_CHARS <= text.length && budget.left >= 0; ) {
      const bucket = this.needles.get(text.slice(start, start + MIN_CHARS));
      const longest = bucket === undefined ? null : this.longestAt(text, start, bucket, budget);
      if (longest !== null) {
        yield longest;
      }
      // Within a short one, another may start and end after it.
      start = longest !== null && longest.end - start > HEAD_CHARS ? longest.end : start + 1;
    }
  }

  private longestAt(text: string, start: number, { byHead, lengths }: Bucket, budget: Budget): Span | null {
    for (const length of lengths) {
      budget.left -= length;
      const alike = start + length > text.length ? undefined : byHead.get(text.slice(start, start + length));
      if (alike === undefined) {
        continue;
      }
      let longest: Span | null = null;
      for (const needle of alike) {
        const span = this.spanOf(text, start, needle, budget);
        if (longest === null || span.end > longest.end || (span.end === longest.end && (longest.secret?.ref ?? null) === null)) {
          longest = span;
        }
        if (budget.left < 0) {
          break;
        }
      }
      return longest; // A shorter head is within this one.
    }
    return null;
  }

  /** From `start`, where the head of the needle is. */
  private spanOf(text: string, start: number, { text: needle, secret, isBase64 }: Needle, budget: Budget): Span {
    let length = Math.min(needle.length, HEAD_CHARS);
    while (length < needle.length && text[start + length] === needle[length]) {
      length++;
    }
    budget.left -= length - Math.min(needle.length, HEAD_CHARS) + 1;
    // The start of a long secret, cut or changed after that, is hidden too.
    const isWhole = length === needle.length;
    let end = start + length;
    while (isWhole && isBase64 && text[end] === "=" && (end - start) % 4 !== 0) {
      end++; // Its padding.
    }
    return { start, end, secret: isWhole ? secret : null };
  }

  private shown(secret: Secret | null): string {
    const ref = secret?.ref ?? null;
    if (secret === null || ref === null) {
      return "[secret]";
    }
    const label = this.labels.get(secret) ?? (this.isUnsafeName(ref.name) ? "[secret]" : `[secret: ${ref.ref} ${ref.name}]`);
    this.labels.set(secret, label);
    return label;
  }

  /** Whether a name, which the page chose, holds a secret itself or could be read as something else. */
  private isUnsafeName(name: string): boolean {
    const budget: Budget = { left: MIN_WORK };
    return name.length > MAX_NAME_CHARS || /[[\]\p{C}]/u.test(name) || !this.knownSpans(name, budget).next().done || !this.shortSpans(name).next().done || budget.left < 0 || !keySpans(name).next().done;
  }
}
