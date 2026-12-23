/**
 * The home page's submission: turns what the user typed on `chipper://home` into the URL to
 * load. Pure; the page sends only a mode and a text, never a URL.
 *
 * Ported from `chipper-core::home`.
 */

import { searchUrl } from "./address";

/** Where the "ask" mode sends the question. */
export const ASK_BASE_URL = "https://claude.ai/new";
/** Longest accepted text, in characters. */
export const MAX_TEXT_CHARS = 4000;
/** Longest percent-encoded query put in a URL, in bytes. */
export const MAX_ENCODED_QUERY_BYTES = 7000;

export type HomeMode = "search" | "ask";

/** Where an ask goes: to the agent on this computer, or to claude.ai. */
export type HomeTarget = "agent" | "web";

export type HomeErrorKind = "empty" | "too-long" | "control-chars";

const MESSAGES: Readonly<Record<HomeErrorKind, string>> = {
  empty: "nothing to send",
  "too-long": "the text is too long",
  "control-chars": "the text contains control characters",
};

/** Why a home-page text was refused. `message` is what the page may show. */
export class HomeError extends Error {
  constructor(readonly kind: HomeErrorKind) {
    super(MESSAGES[kind]);
    this.name = "HomeError";
  }
}

/** Parses the mode sent by the page; anything but the two known values is `null`. */
export function parseMode(value: string): HomeMode | null {
  return value === "search" || value === "ask" ? value : null;
}

/** Parses the target sent by the page; anything but the two known values is `null`. */
export function parseTarget(value: unknown): HomeTarget | null {
  return value === "agent" || value === "web" ? value : null;
}

/** The trimmed text, or a {@link HomeError}. Only `\n` and `\t` may be control characters. */
export function validateText(text: string): string {
  const characters = Array.from(text);
  if (characters.length > MAX_TEXT_CHARS) {
    throw new HomeError("too-long");
  }
  if (characters.some((c) => /\p{Cc}/u.test(c) && c !== "\n" && c !== "\t")) {
    throw new HomeError("control-chars");
  }
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new HomeError("empty");
  }
  return trimmed;
}

/** The URL to load for a submission, or throws a {@link HomeError}. */
export function submissionUrl(mode: HomeMode, text: string): string {
  const valid = validateText(text);
  if (mode === "search") {
    const oneLine = valid.split(/\s+/u).join(" ");
    return searchUrl(fitEncoded(oneLine));
  }
  return `${ASK_BASE_URL}?q=${encodeURIComponent(fitEncoded(valid))}`;
}

/** The longest prefix of `text` whose percent-encoding stays within the byte cap. */
function fitEncoded(text: string): string {
  let used = 0;
  let end = text.length;
  let index = 0;
  for (const character of text) {
    used += encodeURIComponent(character).length;
    if (used > MAX_ENCODED_QUERY_BYTES) {
      end = index;
      break;
    }
    index += character.length;
  }
  return text.slice(0, end).trimEnd();
}
