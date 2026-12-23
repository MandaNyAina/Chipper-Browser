/**
 * Hides secrets in what the agent is given: the values learned from the page (cookies, storage,
 * headers), however they are escaped, and what looks like a secret. Best effort: a page can always
 * write a secret in a way that is not known here.
 */

import type { RequestRef } from "./request";
import { holdsCard } from "./target";
import { decoded, KEY } from "./trace";

/** A shorter value is too common a text to be hidden everywhere. */
const MIN_CHARS = 8;
const MIN_RANDOM_CHARS = 24;
/** What is compared at each place of a text. Past it, a value is followed only where it began. */
const HEAD_CHARS = 256;
/** No common key is so long, and reading one takes time that grows with the square of its length. */
const MAX_KEY_CHARS = 1024;
/** JSON in JSON in an address. */
const MAX_ESCAPES = 3;
const MAX_NAME_CHARS = 200;

/** Of an address, of JSON and scripts, and of HTML. */
const ESCAPE = /(?:%[\da-f]{2})+|\\(?:u[\da-f]{4}|x[\da-f]{2}|["'\\/bfnrt])|&(?:#\d{1,8}|#x[\da-f]{1,8}|amp|quot|apos|lt|gt);/giu;
const CONTROLS: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
/** An ordinary id of a database, bare or as in `order_<id>`. */
const DATABASE_ID = /^(?:[A-Za-z]+[_-])*[\da-f]{24}$/u;
const UUID = /(?<![A-Za-z\d])[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?![A-Za-z\d])/giu;

interface Secret {
  ref: RequestRef | null;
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
  private readonly needles = new Map<string, Needle[]>();

  /** `ref`: how a request can name this value. The first one given is kept. */
  learn(value: string, ref: RequestRef | null): void {
    const plain = value.trim();
    if (plain.length < MIN_CHARS) {
      return;
    }
    const known = this.secrets.get(plain);
    if (known !== undefined) {
      known.ref ??= ref;
      return;
    }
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

  mask(text: string): string {
    let result = "";
    let end = 0;
    for (const span of this.spans(text)) {
      result += text.slice(end, span.start) + this.shown(span.secret);
      end = span.end;
    }
    return result + text.slice(end);
  }

  /** Whether `mask` would hide something. */
  holds(text: string): boolean {
    return this.spans(text).length > 0;
  }

  private addNeedle(needle: Needle): void {
    if (needle.text.length < MIN_CHARS) {
      return;
    }
    const key = needle.text.slice(0, MIN_CHARS);
    const alike = this.needles.get(key);
    if (alike === undefined) {
      this.needles.set(key, [needle]);
    } else {
      alike.push(needle);
    }
  }

  /** What to hide, in order. Those that overlap are one, so that no end of a secret is left. */
  private spans(text: string): Span[] {
    const found: Span[] = [];
    let view: View | null = { text, starts: null, ends: null };
    for (let level = 0; view !== null && level <= MAX_ESCAPES; level++) {
      const { starts, ends }: View = view;
      // The end of an escape is no part of the text after it: `%2F<id>` is an id. The next view reads both.
      const plain = level < MAX_ESCAPES ? view.text.replace(ESCAPE, (escape) => " ".repeat(escape.length)) : view.text;
      for (const search of [this.knownSpans(view.text), keySpans(view.text), randomSpans(plain)]) {
        for (const { start, end, secret } of search) {
          found.push({ start: starts?.[start] ?? start, end: ends?.[end - 1] ?? end, secret });
        }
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

  private *knownSpans(text: string): Generator<Span> {
    if (this.needles.size === 0) {
      return;
    }
    for (let start = 0; start + MIN_CHARS <= text.length; ) {
      let longest: Span | null = null;
      for (const needle of this.needles.get(text.slice(start, start + MIN_CHARS)) ?? []) {
        const span = this.spanOf(text, start, needle);
        if (span !== null && (longest === null || span.end > longest.end || (span.end === longest.end && (longest.secret?.ref ?? null) === null))) {
          longest = span;
        }
      }
      if (longest !== null) {
        yield longest;
      }
      // Within a short one, another may start and end after it.
      start = longest !== null && longest.end - start > HEAD_CHARS ? longest.end : start + 1;
    }
  }

  private spanOf(text: string, start: number, { text: needle, secret, isBase64 }: Needle): Span | null {
    if (!text.startsWith(needle.slice(0, HEAD_CHARS), start)) {
      return null;
    }
    let length = Math.min(needle.length, HEAD_CHARS);
    while (length < needle.length && text[start + length] === needle[length]) {
      length++;
    }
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
    return ref === null || this.isUnsafeName(ref.name) ? "[secret]" : `[secret: ${ref.ref} ${ref.name}]`;
  }

  /** Whether a name, which the page chose, holds a secret itself or could be read as something else. */
  private isUnsafeName(name: string): boolean {
    return name.length > MAX_NAME_CHARS || /[[\]\p{C}]/u.test(name) || !this.knownSpans(name).next().done || !keySpans(name).next().done;
  }
}
