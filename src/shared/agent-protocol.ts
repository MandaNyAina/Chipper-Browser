/**
 * Messages between the main process and the agent process.
 *
 * The agent process runs a model that reads hostile pages, so what it sends is untrusted: size
 * capped, parsed field by field into a fresh copy, and anything unexpected is refused. Errors never
 * repeat the data they refuse.
 */

import type { ProviderSecrets, ProviderSettings } from "./agent-config";
import { KEYS, type Key } from "./keys";
import { parseRequest, RequestError, type RequestSpec } from "./request";

export { KEYS } from "./keys";

export const TOOL_NAMES = [
  "open_url",
  "snapshot",
  "read_text",
  "read",
  "expect",
  "click",
  "type",
  "select",
  "press_key",
  "scroll",
  "wait",
  "go_back",
  "screenshot",
  "ask_user",
  "save_report",
  "remember",
  "list_actions",
  "run_action",
  "list_requests",
  "read_request",
  "request",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export interface RunConfig {
  readonly settings: ProviderSettings;
  readonly secrets: ProviderSecrets;
}

export type MainToAgent =
  | {
      readonly type: "start";
      readonly runId: string;
      readonly config: RunConfig;
      readonly skillsDir: string;
      readonly memory: string;
      readonly history: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
      readonly prompt: string;
    }
  /** `image` is a PNG in base64. */
  | { readonly type: "tool-result"; readonly callId: string; readonly ok: boolean; readonly content: string; readonly image: string | null }
  | { readonly type: "test"; readonly runId: string; readonly config: RunConfig; readonly skillsDir: string }
  /** Asks what to leave out of a recorded task before it is saved. `steps` is JSON. */
  | { readonly type: "cleanup"; readonly runId: string; readonly config: RunConfig; readonly steps: string }
  | { readonly type: "stop"; readonly runId: string };

export type AgentToMain =
  | { readonly type: "tool-call"; readonly runId: string; readonly callId: string; readonly name: ToolName; readonly args: Record<string, unknown> }
  | { readonly type: "usage"; readonly runId: string; readonly input: number; readonly output: number }
  | { readonly type: "done"; readonly runId: string; readonly text: string }
  /** The answer to `cleanup`. The proposal comes from the model: `parseCleanup` checks it. */
  | { readonly type: "cleaned"; readonly runId: string; readonly proposal: Record<string, unknown> }
  | { readonly type: "error"; readonly runId: string; readonly message: string };

/** A tool call whose arguments have been checked. */
export type ToolCall =
  | { readonly name: "snapshot" | "read_text" | "go_back" | "screenshot" | "list_actions" | "list_requests" }
  | { readonly name: "open_url"; readonly url: string }
  /** `as` names what is read, in a recorded action. `settled`: once its text no longer changes. */
  | { readonly name: "read"; readonly ref: string; readonly as: string; readonly settled: boolean }
  | { readonly name: "expect"; readonly text: string }
  | { readonly name: "click"; readonly ref: string; readonly sensitive: boolean }
  | { readonly name: "type"; readonly ref: string; readonly text: string; readonly sensitive: boolean }
  | { readonly name: "select"; readonly ref: string; readonly value: string; readonly sensitive: boolean }
  | { readonly name: "press_key"; readonly key: Key }
  | { readonly name: "scroll"; readonly direction: "up" | "down" }
  | { readonly name: "wait"; readonly seconds: number }
  | { readonly name: "ask_user"; readonly question: string }
  | { readonly name: "save_report"; readonly title: string; readonly markdown: string }
  | { readonly name: "remember"; readonly note: string }
  | RequestCall
  /** `id` is one that `list_requests` gave. */
  | { readonly name: "read_request"; readonly id: string }
  /** `id` is that of a library entry, and `values` those of its parameters. */
  | { readonly name: "run_action"; readonly id: string; readonly values: Readonly<Record<string, string>> };

/** A request to send from the page. Its holes only take references. */
export interface RequestCall {
  readonly name: "request";
  readonly request: RequestSpec;
  /** Values of the answer to keep, for the `answer` references of later requests. */
  readonly extract: readonly { readonly path: string; readonly as: string }[];
  /** What the site writes at the end of an answer it does not close. */
  readonly endMarker: string | null;
  readonly timeoutMs: number;
}

/** Longest message, as JSON in bytes. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Longest `done` message or `save_report` call: they carry a report, which may be 1 MiB. */
export const MAX_LARGE_MESSAGE_BYTES = 1536 * 1024;

const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_URL_BYTES = 8192;
const MAX_ID_CHARS = 200;
const MAX_REF_BYTES = 64;
const MAX_TITLE_BYTES = 200;
const MAX_LABEL_BYTES = 100;
const MAX_EXPECTED_BYTES = 1000;
const MAX_WAIT_SECONDS = 10;
const MAX_EXTRACTS = 20;
const MAX_PATH_BYTES = 200;
const DEFAULT_ANSWER_SECONDS = 60;
const MAX_ANSWER_SECONDS = 300;
/** As many as a library entry may have. */
const MAX_VALUES = 50;
const MAX_VALUE_BYTES = 8192;

/** A message or tool call that was refused. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

type Fields = Readonly<Record<string, unknown>>;

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(fields: Fields, allowed: readonly string[]): void {
  if (Object.keys(fields).some((key) => !allowed.includes(key))) {
    throw new ProtocolError("unexpected field");
  }
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], error: string): T {
  const found = allowed.find((item) => item === value);
  if (found === undefined) {
    throw new ProtocolError(error);
  }
  return found;
}

function text(fields: Fields, key: string): string {
  const value = fields[key];
  if (typeof value !== "string") {
    throw new ProtocolError(`field \`${key}\` must be a string`);
  }
  return value;
}

function id(fields: Fields, key: string): string {
  const value = text(fields, key);
  if (value === "" || value.length > MAX_ID_CHARS) {
    throw new ProtocolError(`field \`${key}\` is not an id`);
  }
  return value;
}

function count(fields: Fields, key: string): number {
  const value = fields[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError(`field \`${key}\` must be a count`);
  }
  return value;
}

/** A copy made of JSON values only, with its size. The process channel carries richer objects. */
function jsonCopy(raw: unknown): { value: unknown; bytes: number } {
  let json: string | undefined;
  try {
    json = JSON.stringify(raw);
  } catch {
    // Cycles and BigInt: refused below.
  }
  if (json === undefined) {
    throw new ProtocolError("message is not JSON");
  }
  // Over the cap in UTF-16 units is over it in bytes too: refuse before encoding a huge string.
  const bytes = json.length > MAX_LARGE_MESSAGE_BYTES ? json.length : utf8Length(json);
  if (bytes > MAX_LARGE_MESSAGE_BYTES) {
    throw new ProtocolError("message too large");
  }
  return { value: JSON.parse(json), bytes };
}

/** Validates a message from the agent process. Throws {@link ProtocolError}. */
export function parseAgentToMain(raw: unknown): AgentToMain {
  const { value, bytes } = jsonCopy(raw);
  if (!isObject(value)) {
    throw new ProtocolError("message is not an object");
  }
  const message = build(value);
  const large = message.type === "done" || (message.type === "tool-call" && message.name === "save_report");
  if (bytes > MAX_MESSAGE_BYTES && !large) {
    throw new ProtocolError("message too large");
  }
  return message;
}

function build(fields: Fields): AgentToMain {
  const type = oneOf(fields.type, ["tool-call", "usage", "done", "cleaned", "error"], "unknown message type");
  const runId = id(fields, "runId");
  switch (type) {
    case "tool-call": {
      onlyKeys(fields, ["type", "runId", "callId", "name", "args"]);
      const args = fields.args;
      if (!isObject(args)) {
        throw new ProtocolError("field `args` must be an object");
      }
      // The arguments come from the model: `parseToolArgs` checks them, so that a bad one is an
      // error returned to the model rather than a broken channel.
      return { type, runId, callId: id(fields, "callId"), name: oneOf(fields.name, TOOL_NAMES, "unknown tool"), args };
    }
    case "usage":
      onlyKeys(fields, ["type", "runId", "input", "output"]);
      return { type, runId, input: count(fields, "input"), output: count(fields, "output") };
    case "done":
      onlyKeys(fields, ["type", "runId", "text"]);
      return { type, runId, text: text(fields, "text") };
    case "cleaned": {
      onlyKeys(fields, ["type", "runId", "proposal"]);
      const { proposal } = fields;
      if (!isObject(proposal)) {
        throw new ProtocolError("field `proposal` must be an object");
      }
      return { type, runId, proposal };
    }
    case "error":
      onlyKeys(fields, ["type", "runId", "message"]);
      return { type, runId, message: text(fields, "message") };
  }
}

/** A string argument of at most `max` bytes. `multiline` also lets tabs and newlines through. */
function argument(args: Fields, key: string, max: number, multiline = false): string {
  const value = text(args, key);
  if (value.length > max || utf8Length(value) > max) {
    throw new ProtocolError(`field \`${key}\` is too long`);
  }
  if (/\p{Cc}/u.test(multiline ? value.replace(/[\t\n\r]/gu, "") : value)) {
    throw new ProtocolError(`field \`${key}\` contains control characters`);
  }
  return value;
}

function required(args: Fields, key: string, max: number, multiline = false): string {
  const value = argument(args, key, max, multiline);
  if (value.trim() === "") {
    throw new ProtocolError(`field \`${key}\` is empty`);
  }
  return value;
}

/** Absent means `false`. */
function flag(args: Fields, key: "sensitive" | "settled"): boolean {
  const value = args[key] === undefined ? false : args[key];
  if (typeof value !== "boolean") {
    throw new ProtocolError(`field \`${key}\` must be a boolean`);
  }
  return value;
}

/** The names are checked against those of the entry, once it is read. */
function entryValues(raw: unknown): Readonly<Record<string, string>> {
  if (!isObject(raw) || Object.keys(raw).length > MAX_VALUES) {
    throw new ProtocolError("field `values` is not valid");
  }
  return Object.fromEntries(Object.keys(raw).map((name) => [name, argument(raw, name, MAX_VALUE_BYTES, true)]));
}

/** What a value that is read is called. */
function label(args: Fields): string {
  const as = required(args, "as", MAX_LABEL_BYTES);
  if (as === "__proto__") {
    throw new ProtocolError("field `as` is not a name"); // It would not stay a key in the record of reads.
  }
  return as;
}

function extracts(raw: unknown): RequestCall["extract"] {
  if (!Array.isArray(raw) || raw.length > MAX_EXTRACTS) {
    throw new ProtocolError("field `extract` is not valid");
  }
  const list = (raw as readonly unknown[]).map((item) => {
    if (!isObject(item)) {
      throw new ProtocolError("field `extract` is not valid");
    }
    onlyKeys(item, ["path", "as"]);
    return { path: required(item, "path", MAX_PATH_BYTES), as: label(item) };
  });
  if (new Set(list.map(({ as }) => as)).size < list.length) {
    throw new ProtocolError("two values of `extract` have the same name");
  }
  return list;
}

function requestCall({ extract = [], end_marker: endMarker, timeout_seconds: seconds = DEFAULT_ANSWER_SECONDS, ...request }: Fields): RequestCall {
  if (typeof seconds !== "number" || !(seconds > 0)) {
    throw new ProtocolError("field `timeout_seconds` must be a positive number");
  }
  let spec: RequestSpec;
  try {
    spec = parseRequest(request);
  } catch (error) {
    // Its messages never quote the request.
    throw error instanceof RequestError ? new ProtocolError(error.message) : error;
  }
  if (spec.holes.some((hole) => "param" in hole)) {
    throw new ProtocolError("a hole only takes a reference here: write the other values out");
  }
  return {
    name: "request",
    request: spec,
    extract: extracts(extract),
    endMarker: endMarker === undefined ? null : required({ endMarker }, "endMarker", MAX_LABEL_BYTES, true),
    timeoutMs: Math.min(seconds, MAX_ANSWER_SECONDS) * 1000,
  };
}

/** Validates the arguments the model gave to a tool. Throws {@link ProtocolError}. */
export function parseToolArgs(name: ToolName, args: Record<string, unknown>): ToolCall {
  switch (name) {
    case "snapshot":
    case "read_text":
    case "go_back":
    case "screenshot":
    case "list_actions":
    case "list_requests":
      onlyKeys(args, []);
      return { name };
    case "open_url":
      onlyKeys(args, ["url"]);
      return { name, url: required(args, "url", MAX_URL_BYTES) };
    case "read": {
      onlyKeys(args, ["ref", "as", "settled"]);
      return { name, ref: required(args, "ref", MAX_REF_BYTES), as: label(args), settled: flag(args, "settled") };
    }
    case "expect":
      onlyKeys(args, ["text"]);
      return { name, text: required(args, "text", MAX_EXPECTED_BYTES) };
    case "click":
      onlyKeys(args, ["ref", "sensitive"]);
      return { name, ref: required(args, "ref", MAX_REF_BYTES), sensitive: flag(args, "sensitive") };
    case "type":
      onlyKeys(args, ["ref", "text", "sensitive"]);
      return {
        name,
        ref: required(args, "ref", MAX_REF_BYTES),
        text: argument(args, "text", MAX_MESSAGE_BYTES, true),
        sensitive: flag(args, "sensitive"),
      };
    case "select":
      onlyKeys(args, ["ref", "value", "sensitive"]);
      return {
        name,
        ref: required(args, "ref", MAX_REF_BYTES),
        value: argument(args, "value", MAX_MESSAGE_BYTES),
        sensitive: flag(args, "sensitive"),
      };
    case "press_key":
      onlyKeys(args, ["key"]);
      return { name, key: oneOf(args.key, KEYS, "this key is not allowed") };
    case "scroll":
      onlyKeys(args, ["direction"]);
      return { name, direction: oneOf(args.direction, ["up", "down"], "direction must be up or down") };
    case "wait": {
      onlyKeys(args, ["seconds"]);
      const seconds = args.seconds;
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
        throw new ProtocolError("field `seconds` must be a positive number");
      }
      return { name, seconds: Math.min(seconds, MAX_WAIT_SECONDS) };
    }
    case "ask_user":
      onlyKeys(args, ["question"]);
      return { name, question: required(args, "question", MAX_MESSAGE_BYTES, true) };
    case "save_report":
      onlyKeys(args, ["title", "markdown"]);
      return {
        name,
        title: required(args, "title", MAX_TITLE_BYTES),
        markdown: required(args, "markdown", MAX_REPORT_BYTES, true),
      };
    case "remember":
      onlyKeys(args, ["note"]);
      return { name, note: required(args, "note", MAX_MESSAGE_BYTES, true) };
    case "read_request":
      onlyKeys(args, ["id"]);
      return { name, id: required(args, "id", MAX_REF_BYTES) };
    case "request":
      return requestCall(args);
    case "run_action":
      onlyKeys(args, ["id", "values"]);
      return { name, id: required(args, "id", MAX_ID_CHARS), values: args.values === undefined ? {} : entryValues(args.values) };
  }
}
