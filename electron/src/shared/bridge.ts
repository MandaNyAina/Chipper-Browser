/**
 * UI <-> main process bridge: messages from our own pages.
 *
 * Ported from `chipper-app::bridge`. Pure: no Electron types. Incoming messages are JSON
 * objects `{"op": "...", ...}`; anything malformed is a {@link BridgeError}, never another
 * exception. Five pages may send messages ({@link Sender}); each has its own set of ops and
 * the dispatcher refuses the others ({@link opAllowed}).
 */

import { parseMode, validateText, HomeError, type HomeMode } from "./home";

/** Longest accepted address-bar input / URL, in bytes. */
export const MAX_INPUT_BYTES = 8192;
/** Longest accepted raw message, in bytes (checked before JSON parsing). */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Longest accepted blocklist pattern, in bytes. */
export const MAX_PATTERN_BYTES = 2048;
/** Longest accepted query text, in bytes. */
export const MAX_QUERY_BYTES = 1024;
/** Longest URL accepted from the history page, in bytes. */
export const MAX_HISTORY_URL_BYTES = 2048;
/** Most rows the suggestion list can have. */
export const MAX_SUGGESTION_ROWS = 6;
/** Largest accepted menu coordinate (CSS px). */
export const MAX_COORD = 100_000;
/** Largest accepted tab id. */
const MAX_TAB_ID = 0xffff_ffff;

/** Which of our pages sent a message (decided by the main process, never by the page). */
export type Sender = "toolbar" | "blocklist-page" | "home-page" | "history-page" | "suggest-page";

/** An operation requested by one of our pages. */
export type Op =
  | { readonly op: "tab.new"; readonly url: string | null }
  | { readonly op: "tab.close" | "tab.activate" | "tab.back" | "tab.forward" | "tab.reload" | "tab.stop"; readonly id: number }
  | { readonly op: "tab.navigate"; readonly id: number; readonly input: string }
  | { readonly op: "bookmark.toggle" | "bookmark.list" | "blocklist.open" | "blocklist.list" | "os.fullscreen.toggle" }
  | { readonly op: "bookmark.remove"; readonly url: string }
  | { readonly op: "bookmark.menu"; readonly x: number; readonly y: number }
  | { readonly op: "blocklist.add" | "blocklist.remove"; readonly pattern: string }
  | { readonly op: "blocklist.set_enabled"; readonly pattern: string; readonly enabled: boolean }
  | { readonly op: "home.go"; readonly mode: HomeMode; readonly text: string }
  | { readonly op: "history.suggest"; readonly text: string; readonly x: number; readonly y: number; readonly width: number }
  | { readonly op: "history.select"; readonly index: number | null }
  | { readonly op: "history.hide" | "history.open" | "history.clear" }
  | { readonly op: "history.pick"; readonly index: number }
  | { readonly op: "history.list"; readonly query: string }
  | { readonly op: "history.delete"; readonly url: string };

/** Why a message was rejected. `message` is what the page receives. */
export class BridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeError";
  }
}

const AUDIENCE: Readonly<Record<Op["op"], Sender>> = {
  "tab.new": "toolbar",
  "tab.close": "toolbar",
  "tab.activate": "toolbar",
  "tab.navigate": "toolbar",
  "tab.back": "toolbar",
  "tab.forward": "toolbar",
  "tab.reload": "toolbar",
  "tab.stop": "toolbar",
  "bookmark.toggle": "toolbar",
  "bookmark.list": "toolbar",
  "bookmark.remove": "toolbar",
  "bookmark.menu": "toolbar",
  "os.fullscreen.toggle": "toolbar",
  "blocklist.open": "toolbar",
  "history.suggest": "toolbar",
  "history.select": "toolbar",
  "history.hide": "toolbar",
  "history.open": "toolbar",
  "blocklist.list": "blocklist-page",
  "blocklist.add": "blocklist-page",
  "blocklist.remove": "blocklist-page",
  "blocklist.set_enabled": "blocklist-page",
  "home.go": "home-page",
  "history.pick": "suggest-page",
  "history.list": "history-page",
  "history.delete": "history-page",
  "history.clear": "history-page",
};

/** The one page that may send `op`. */
export function audience(op: Op): Sender {
  return AUDIENCE[op.op];
}

/** Whether `sender` may run `op`: every op has exactly one page that may send it. */
export function opAllowed(sender: Sender, op: Op): boolean {
  return audience(op) === sender;
}

/** The tab an op names, for the ops that name one. */
export function opTabId(op: Op): number | null {
  switch (op.op) {
    case "tab.close":
    case "tab.activate":
    case "tab.navigate":
    case "tab.back":
    case "tab.forward":
    case "tab.reload":
    case "tab.stop":
      return op.id;
    default:
      return null;
  }
}

type Fields = Readonly<Record<string, unknown>>;

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

/** Parses one message. Unknown fields are ignored. Throws only {@link BridgeError}. */
export function parseMessage(raw: string): Op {
  // A UTF-16 length over the cap is over it in bytes too: refuse before encoding a huge string.
  if (raw.length > MAX_MESSAGE_BYTES || utf8Length(raw) > MAX_MESSAGE_BYTES) {
    throw new BridgeError("message too large");
  }
  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    throw new BridgeError("invalid JSON");
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) {
    throw new BridgeError("message is not a JSON object");
  }
  const fields = root as Fields;
  const op = fields.op;
  if (op === undefined) {
    throw new BridgeError("missing field `op`");
  }
  if (typeof op !== "string") {
    throw new BridgeError("field `op` has the wrong type");
  }
  return build(op, fields);
}

function build(op: string, fields: Fields): Op {
  switch (op) {
    case "tab.new":
      return { op, url: optionalText(fields, "url") };
    case "tab.close":
    case "tab.activate":
    case "tab.back":
    case "tab.forward":
    case "tab.reload":
    case "tab.stop":
      return { op, id: tabId(fields) };
    case "tab.navigate": {
      const input = optionalText(fields, "input");
      if (input === null) {
        throw new BridgeError("missing field `input`");
      }
      return { op, id: tabId(fields), input };
    }
    case "bookmark.toggle":
    case "bookmark.list":
    case "blocklist.open":
    case "blocklist.list":
    case "os.fullscreen.toggle":
    case "history.hide":
    case "history.open":
    case "history.clear":
      return { op };
    case "bookmark.remove":
      return { op, url: optionalNonNull(optionalText(fields, "url"), "url") };
    case "bookmark.menu":
      return { op, x: coordinate(fields, "x"), y: coordinate(fields, "y") };
    case "blocklist.add":
    case "blocklist.remove":
      return { op, pattern: plainText(fields, "pattern", MAX_PATTERN_BYTES) };
    case "blocklist.set_enabled": {
      const enabled = fields.enabled;
      if (enabled === undefined) {
        throw new BridgeError("missing field `enabled`");
      }
      if (typeof enabled !== "boolean") {
        throw new BridgeError("field `enabled` has the wrong type");
      }
      return { op, pattern: plainText(fields, "pattern", MAX_PATTERN_BYTES), enabled };
    }
    case "home.go":
      return homeGo(fields);
    case "history.suggest":
      return {
        op,
        text: plainText(fields, "text", MAX_QUERY_BYTES),
        x: coordinate(fields, "x"),
        y: coordinate(fields, "y"),
        width: coordinate(fields, "width"),
      };
    case "history.select": {
      const index = fields.index;
      return { op, index: index === undefined || index === null ? null : rowIndex(fields) };
    }
    case "history.pick":
      return { op, index: rowIndex(fields) };
    case "history.list": {
      const query = fields.query;
      return { op, query: query === undefined || query === null ? "" : plainText(fields, "query", MAX_QUERY_BYTES) };
    }
    case "history.delete":
      return { op, url: plainText(fields, "url", MAX_HISTORY_URL_BYTES) };
    default:
      throw new BridgeError("unknown op");
  }
}

/** `home.go {mode, text}`; every other field is ignored, so a URL sent by the page is never read. */
function homeGo(fields: Fields): Op {
  const rawMode = fields.mode;
  if (rawMode === undefined) {
    throw new BridgeError("missing field `mode`");
  }
  if (typeof rawMode !== "string") {
    throw new BridgeError("field `mode` has the wrong type");
  }
  const mode = parseMode(rawMode);
  if (mode === null) {
    throw new BridgeError("field `mode` is out of range");
  }
  const text = fields.text;
  if (text === undefined) {
    throw new BridgeError("missing field `text`");
  }
  if (typeof text !== "string") {
    throw new BridgeError("field `text` has the wrong type");
  }
  try {
    validateText(text);
  } catch (error) {
    if (error instanceof HomeError) {
      const reasons = { empty: "is empty", "too-long": "is too long", "control-chars": "contains control characters" } as const;
      throw new BridgeError(`field \`text\` ${reasons[error.kind]}`);
    }
    throw error;
  }
  return { op: "home.go", mode, text };
}

function tabId(fields: Fields): number {
  const id = fields.id;
  if (id === undefined) {
    throw new BridgeError("missing field `id`");
  }
  if (typeof id !== "number") {
    throw new BridgeError("field `id` has the wrong type");
  }
  if (!Number.isInteger(id) || id < 0 || id > MAX_TAB_ID) {
    throw new BridgeError("field `id` is out of range");
  }
  return id;
}

function rowIndex(fields: Fields): number {
  const index = fields.index;
  if (index === undefined) {
    throw new BridgeError("missing field `index`");
  }
  if (typeof index !== "number") {
    throw new BridgeError("field `index` has the wrong type");
  }
  if (!Number.isInteger(index) || index < 0 || index >= MAX_SUGGESTION_ROWS) {
    throw new BridgeError("field `index` is out of range");
  }
  return index;
}

function coordinate(fields: Fields, key: string): number {
  const value = fields[key];
  if (value === undefined) {
    throw new BridgeError(`missing field \`${key}\``);
  }
  if (typeof value !== "number") {
    throw new BridgeError(`field \`${key}\` has the wrong type`);
  }
  if (!Number.isInteger(value) || value < 0 || value > MAX_COORD) {
    throw new BridgeError(`field \`${key}\` is out of range`);
  }
  return value;
}

/** Required string field of at most `max` bytes without control characters. */
function plainText(fields: Fields, key: string, max: number): string {
  const value = fields[key];
  if (value === undefined) {
    throw new BridgeError(`missing field \`${key}\``);
  }
  if (typeof value !== "string") {
    throw new BridgeError(`field \`${key}\` has the wrong type`);
  }
  if (utf8Length(value) > max) {
    throw new BridgeError(`field \`${key}\` is too long`);
  }
  if (/\p{Cc}/u.test(value)) {
    throw new BridgeError(`field \`${key}\` contains control characters`);
  }
  return value;
}

/** Optional string field (absent or `null` -> `null`), at most {@link MAX_INPUT_BYTES}. */
function optionalText(fields: Fields, key: string): string | null {
  const value = fields[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new BridgeError(`field \`${key}\` has the wrong type`);
  }
  if (utf8Length(value) > MAX_INPUT_BYTES) {
    throw new BridgeError(`field \`${key}\` is too long`);
  }
  return value;
}

function optionalNonNull(value: string | null, key: string): string {
  if (value === null) {
    throw new BridgeError(`missing field \`${key}\``);
  }
  return value;
}
