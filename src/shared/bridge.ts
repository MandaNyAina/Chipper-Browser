/**
 * UI <-> main process bridge: messages from our own pages.
 *
 * Ported from `chipper-app::bridge`. Pure: no Electron types. Incoming messages are JSON
 * objects `{"op": "...", ...}`; anything malformed is a {@link BridgeError}, never another
 * exception. Eight pages may send messages ({@link Sender}); each has its own set of ops and
 * the dispatcher refuses the others ({@link opAllowed}).
 */

import type { ProviderSecrets } from "./agent-config";
import { isMaxAmount, MAX_VARIABLE } from "./approval-rule";
import type { Amount } from "./agent-types";
import { MAX_DESCRIPTION_CHARS, parseChoices, type SaveChoices } from "./cleanup";
import { isParamName, LibraryError, MAX_PARAMS } from "./library";
import { MAX_POINTER_BYTES } from "./request";
import { parseMode, parseTarget, validateText, HomeError, type HomeMode, type HomeTarget } from "./home";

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
/** Longest request or answer typed to the agent, in UTF-16 units, as the `maxlength` of its fields. */
export const MAX_PROMPT_CHARS = 8000;
/** Longest id, name or settings field, in bytes. */
const MAX_FIELD_BYTES = 4096;
/** Most lines of the account list. */
const MAX_HOSTS = 500;
/** Largest accepted menu coordinate (CSS px). */
export const MAX_COORD = 100_000;
/** Largest accepted tab id. */
const MAX_TAB_ID = 0xffff_ffff;

/** Which of our pages sent a message (decided by the main process, never by the page). */
export type Sender = "toolbar" | "blocklist-page" | "home-page" | "history-page" | "suggest-page" | "agent-panel" | "settings-page" | "library-page";

/** An operation requested by one of our pages. */
export type Op =
  | { readonly op: "tab.new"; readonly url: string | null }
  | { readonly op: "tab.close" | "tab.activate" | "tab.back" | "tab.forward" | "tab.reload" | "tab.stop"; readonly id: number }
  | { readonly op: "tab.navigate"; readonly id: number; readonly input: string }
  | { readonly op: "bookmark.toggle" | "blocklist.open" | "blocklist.list" | "os.fullscreen.toggle" }
  | { readonly op: "bookmark.menu"; readonly x: number; readonly y: number }
  | { readonly op: "blocklist.add" | "blocklist.remove"; readonly pattern: string }
  | { readonly op: "blocklist.set_enabled"; readonly pattern: string; readonly enabled: boolean }
  | {
      readonly op: "home.go";
      readonly mode: HomeMode;
      readonly text: string;
      /** Where the page told the user an ask goes. `null` for a search. */
      readonly target: HomeTarget | null;
    }
  | { readonly op: "home.state" | "home.settings" }
  | { readonly op: "history.suggest"; readonly text: string; readonly x: number; readonly y: number; readonly width: number }
  | { readonly op: "history.select"; readonly index: number | null }
  | { readonly op: "history.hide" | "history.open" | "history.clear" }
  | { readonly op: "history.pick"; readonly index: number }
  | { readonly op: "history.list"; readonly query: string }
  | { readonly op: "history.delete"; readonly url: string }
  | { readonly op: "agent.toggle" }
  /** Installs the release the button shows. The page names nothing: what it is, is the browser's own. */
  | { readonly op: "update.install" }
  | { readonly op: "agent.state" | "agent.stop" | "agent.resume" | "agent.close" | "agent.conversations" }
  | { readonly op: "agent.ask"; readonly text: string; readonly conversationId: string | null }
  | {
      readonly op: "agent.answer";
      readonly requestId: string;
      readonly choice: "once" | "always" | "no";
      readonly maxAmount: Amount | null;
      /** The fields of a request that "Always" leaves free, as JSON Pointers. Empty for any other action. */
      readonly variable: readonly string[];
    }
  | { readonly op: "agent.reply"; readonly requestId: string; readonly text: string }
  | { readonly op: "agent.open" | "agent.delete"; readonly id: string }
  | { readonly op: "agent.report" | "agent.reveal_report"; readonly name: string }
  /** `id` is the task shown: the steps are the browser's own, the page only says what to do with them. */
  | { readonly op: "library.draft" | "library.cleanup"; readonly id: string; readonly choices: SaveChoices }
  | {
      readonly op: "library.save";
      readonly id: string;
      readonly choices: SaveChoices;
      readonly name: string;
      readonly kind: "action" | "test";
      readonly description: string;
    }
  | { readonly op: "library.open" | "library.list" }
  | { readonly op: "library.get" | "library.delete"; readonly id: string }
  /** Writes a saved test as a Playwright test. The page only names the entry. */
  | { readonly op: "library.export"; readonly id: string }
  /** Shows an exported test in the Finder. `name` is that of its file. */
  | { readonly op: "library.reveal_export"; readonly name: string }
  /** Only the values the user gave: the others are the entry's defaults. */
  | { readonly op: "library.run"; readonly id: string; readonly values: Readonly<Record<string, string>> }
  /** What was read is the browser's own: the panel only names the run. */
  | { readonly op: "library.analyze"; readonly runId: string }
  | { readonly op: "settings.open" | "settings.get" | "settings.test" | "settings.clear_memory" }
  | {
      readonly op: "settings.save";
      readonly provider: string;
      readonly model: string;
      readonly region: string;
      readonly baseUrl: string;
      /** `null` when every key field was left empty: the saved keys stay. */
      readonly secrets: ProviderSecrets | null;
    }
  | {
      /** Which models the provider offers. `secrets: null`: with the saved key, if it is this provider's. */
      readonly op: "settings.models";
      readonly provider: string;
      readonly region: string;
      readonly baseUrl: string;
      readonly secrets: ProviderSecrets | null;
    }
  /** The models of the saved provider, and the one of them to use from now on. */
  | { readonly op: "agent.models" }
  | { readonly op: "agent.bypass"; readonly enabled: boolean }
  | { readonly op: "agent.set_model"; readonly model: string }
  | { readonly op: "settings.accounts"; readonly hosts: readonly string[] }
  | { readonly op: "settings.revoke"; readonly id: string }
  /** Lets programs of this computer drive the browser over MCP, or no longer. */
  | { readonly op: "settings.mcp"; readonly enabled: boolean }
  | { readonly op: "settings.mcp_ask"; readonly enabled: boolean }
  /** Ends what connected programs hold: their tabs, and what they ask. */
  | { readonly op: "agent.disconnect" };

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
  "home.state": "home-page",
  "home.settings": "home-page",
  "history.pick": "suggest-page",
  "history.list": "history-page",
  "history.delete": "history-page",
  "history.clear": "history-page",
  "agent.toggle": "toolbar",
  "update.install": "toolbar",
  "agent.state": "agent-panel",
  "agent.ask": "agent-panel",
  "agent.answer": "agent-panel",
  "agent.reply": "agent-panel",
  "agent.stop": "agent-panel",
  "agent.bypass": "agent-panel",
  "agent.disconnect": "agent-panel",
  "agent.resume": "agent-panel",
  "agent.close": "agent-panel",
  "agent.conversations": "agent-panel",
  "agent.open": "agent-panel",
  "agent.delete": "agent-panel",
  "agent.report": "agent-panel",
  "agent.reveal_report": "agent-panel",
  "library.draft": "agent-panel",
  "library.cleanup": "agent-panel",
  "library.save": "agent-panel",
  "library.open": "agent-panel",
  "library.analyze": "agent-panel",
  "library.list": "library-page",
  "library.get": "library-page",
  "library.run": "library-page",
  "library.delete": "library-page",
  "library.export": "library-page",
  "library.reveal_export": "library-page",
  "settings.open": "agent-panel",
  "settings.get": "settings-page",
  "settings.save": "settings-page",
  "settings.test": "settings-page",
  "settings.models": "settings-page",
  "agent.models": "agent-panel",
  "agent.set_model": "agent-panel",
  "settings.accounts": "settings-page",
  "settings.revoke": "settings-page",
  "settings.mcp": "settings-page",
  "settings.mcp_ask": "settings-page",
  "settings.clear_memory": "settings-page",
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
    case "blocklist.open":
    case "blocklist.list":
    case "os.fullscreen.toggle":
    case "history.hide":
    case "history.open":
    case "history.clear":
    case "agent.toggle":
    case "update.install":
    case "agent.state":
    case "agent.stop":
    case "agent.disconnect":
    case "agent.resume":
    case "agent.close":
    case "agent.conversations":
    case "library.open":
    case "library.list":
    case "agent.models":
    case "settings.open":
    case "settings.get":
    case "settings.test":
    case "settings.clear_memory":
    case "home.state":
    case "home.settings":
      return { op };
    case "agent.ask": {
      const id = fields.conversationId;
      return {
        op,
        text: typedText(fields, "text"),
        conversationId: id === undefined || id === null ? null : plainText(fields, "conversationId", MAX_FIELD_BYTES),
      };
    }
    case "agent.answer":
      return {
        op,
        requestId: plainText(fields, "requestId", MAX_FIELD_BYTES),
        choice: choice(fields),
        maxAmount: maxAmount(fields),
        variable: variable(fields),
      };
    case "agent.reply":
      return { op, requestId: plainText(fields, "requestId", MAX_FIELD_BYTES), text: typedText(fields, "text") };
    case "agent.open":
    case "agent.delete":
    case "library.get":
    case "library.delete":
    case "library.export":
    case "settings.revoke":
      return { op, id: plainText(fields, "id", MAX_FIELD_BYTES) };
    case "agent.report":
    case "agent.reveal_report":
    case "library.reveal_export":
      return { op, name: plainText(fields, "name", MAX_FIELD_BYTES) };
    case "library.draft":
    case "library.cleanup":
      return { op, id: plainText(fields, "id", MAX_FIELD_BYTES), choices: saveChoices(fields) };
    case "library.save":
      return librarySave(fields);
    case "library.run":
      return { op, id: plainText(fields, "id", MAX_FIELD_BYTES), values: runValues(fields) };
    case "library.analyze":
      return { op, runId: plainText(fields, "runId", MAX_FIELD_BYTES) };
    case "settings.save":
      return settingsSave(fields);
    case "agent.set_model":
      return { op: "agent.set_model", model: line(fields, "model") };
    case "settings.models":
      return {
        op: "settings.models",
        provider: line(fields, "provider"),
        region: line(fields, "region"),
        baseUrl: line(fields, "baseUrl"),
        secrets: typedSecrets(fields),
      };
    case "settings.accounts":
      return { op, hosts: hostList(fields) };
    case "agent.bypass":
    case "settings.mcp":
    case "settings.mcp_ask":
      return { op, enabled: boolean(fields, "enabled") };
    case "bookmark.menu":
      return { op, x: coordinate(fields, "x"), y: coordinate(fields, "y") };
    case "blocklist.add":
    case "blocklist.remove":
      return { op, pattern: plainText(fields, "pattern", MAX_PATTERN_BYTES) };
    case "blocklist.set_enabled": {
      const enabled = boolean(fields, "enabled");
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

function boolean(fields: Fields, key: string): boolean {
  const value = fields[key];
  if (value === undefined) {
    throw new BridgeError(`missing field \`${key}\``);
  }
  if (typeof value !== "boolean") {
    throw new BridgeError(`field \`${key}\` has the wrong type`);
  }
  return value;
}

/** `home.go {mode, text, target}`; every other field is ignored, so a URL sent by the page is never read. */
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
  const target = mode === "ask" ? parseTarget(fields.target) : null;
  if (mode === "ask" && target === null) {
    throw new BridgeError("field `target` is out of range");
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
  return { op: "home.go", mode, text, target };
}

function saveChoices(fields: Fields): SaveChoices {
  try {
    return parseChoices(fields.choices);
  } catch (error) {
    if (error instanceof LibraryError) {
      throw new BridgeError("field `choices` is not valid");
    }
    throw error;
  }
}

function librarySave(fields: Fields): Op {
  const { kind } = fields;
  if (kind !== "action" && kind !== "test") {
    throw new BridgeError("field `kind` is out of range");
  }
  const description = typedText(fields, "description");
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new BridgeError("field `description` is too long");
  }
  return {
    op: "library.save",
    id: plainText(fields, "id", MAX_FIELD_BYTES),
    choices: saveChoices(fields),
    name: plainText(fields, "name", MAX_FIELD_BYTES),
    kind,
    description,
  };
}

function runValues(fields: Fields): Readonly<Record<string, string>> {
  const { values } = fields;
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new BridgeError("field `values` has the wrong type");
  }
  const names = Object.keys(values);
  if (names.length > MAX_PARAMS || !names.every(isParamName)) {
    throw new BridgeError("field `values` is not valid");
  }
  return Object.fromEntries(names.map((name) => [name, typedText(values as Fields, name)]));
}

/** A settings field of one line. */
function line(fields: Fields, key: string): string {
  return plainText(fields, key, MAX_FIELD_BYTES);
}

function typedSecrets(fields: Fields): ProviderSecrets | null {
  const secrets = { apiKey: line(fields, "apiKey"), accessKeyId: line(fields, "accessKeyId"), secretAccessKey: line(fields, "secretAccessKey") };
  return Object.values(secrets).every((value) => value.trim() === "") ? null : secrets;
}

function settingsSave(fields: Fields): Op {
  return {
    op: "settings.save",
    provider: line(fields, "provider"),
    model: line(fields, "model"),
    region: line(fields, "region"),
    baseUrl: line(fields, "baseUrl"),
    secrets: typedSecrets(fields),
  };
}

function hostList(fields: Fields): readonly string[] {
  const hosts = fields.hosts;
  if (!Array.isArray(hosts) || hosts.length > MAX_HOSTS) {
    throw new BridgeError("field `hosts` is not a list of a sane length");
  }
  return (hosts as readonly unknown[]).map((host) => plainText({ hosts: host }, "hosts", MAX_FIELD_BYTES));
}

/** Text the user typed: several lines are fine, other control characters are not. */
function typedText(fields: Fields, key: string): string {
  const value = fields[key];
  if (typeof value !== "string") {
    throw new BridgeError(value === undefined ? `missing field \`${key}\`` : `field \`${key}\` has the wrong type`);
  }
  if (value.length > MAX_PROMPT_CHARS) {
    throw new BridgeError(`field \`${key}\` is too long`);
  }
  if (/\p{Cc}/u.test(value.replace(/[\n\r\t]/gu, ""))) {
    throw new BridgeError(`field \`${key}\` contains control characters`);
  }
  return value;
}

function choice(fields: Fields): "once" | "always" | "no" {
  const value = fields.choice;
  if (value !== "once" && value !== "always" && value !== "no") {
    throw new BridgeError("field `choice` is out of range");
  }
  return value;
}

function maxAmount(fields: Fields): Amount | null {
  const raw = fields.maxAmount;
  if (raw === undefined || raw === null) {
    return null;
  }
  const { value, currency } = (typeof raw === "object" ? raw : {}) as Fields;
  if (typeof value !== "number" || typeof currency !== "string" || !isMaxAmount({ value, currency })) {
    throw new BridgeError("field `maxAmount` is not an amount");
  }
  return { value, currency };
}

function variable(fields: Fields): readonly string[] {
  const { variable: raw } = fields;
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_VARIABLE) {
    throw new BridgeError(`field \`variable\` is not a list of at most ${String(MAX_VARIABLE)}`);
  }
  return (raw as readonly unknown[]).map((at) => plainText({ variable: at }, "variable", MAX_POINTER_BYTES));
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
