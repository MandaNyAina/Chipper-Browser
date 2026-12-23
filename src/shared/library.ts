/**
 * The format of a library entry (a recorded action or test) and of its last run.
 *
 * Library files can be copied between machines, so they are hostile input: parsed field by field
 * into a fresh copy, and anything unknown is refused. An entry holds no authorization. Errors never
 * repeat the data they refuse.
 */

import { KEYS, type Key } from "./agent-protocol";

export type StepDo = "open" | "back" | "scroll" | "click" | "type" | "select" | "press" | "read" | "expect";

/** An element described so that it can be found again. `frame` is the origin of its frame. */
export interface Target {
  readonly role: string;
  readonly name: string;
  readonly within: readonly string[];
  readonly frame: string;
  readonly row?: string;
}

export type LibraryStep =
  | { readonly do: "open"; readonly url: string }
  | { readonly do: "back" }
  | { readonly do: "scroll"; readonly direction: "up" | "down" }
  | { readonly do: "click"; readonly target: Target; readonly sensitive?: true }
  | { readonly do: "type"; readonly target: Target; readonly text: string; readonly sensitive?: true }
  | { readonly do: "select"; readonly target: Target; readonly value: string; readonly sensitive?: true }
  | { readonly do: "press"; readonly target: Target | null; readonly key: Key }
  | { readonly do: "read"; readonly target: Target | null; readonly as: string }
  | { readonly do: "expect"; readonly text: string };

export interface Entry {
  readonly version: 1;
  readonly name: string;
  readonly kind: "action" | "test";
  readonly description: string;
  readonly params: readonly { readonly name: string; readonly default?: string }[];
  readonly needsUser: boolean;
  readonly steps: readonly LibraryStep[];
}

export interface RunResult {
  readonly status: "passed" | "failed" | "refused" | "sign-in";
  readonly step?: number;
  readonly reason?: string;
  readonly reads: Readonly<Record<string, string>>;
  readonly at: string;
}

/** An entry, a run or a change that was refused. `message` is shown to the user. */
export class LibraryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LibraryError";
  }
}

const MAX_STEPS = 200;
const MAX_PARAMS = 50;
const MAX_WITHIN = 20;
/** Entry names and the names reads are stored under. */
const MAX_NAME_CHARS = 200;

/** `{name}`: any other use of braces is plain text. */
const PLACEHOLDER = /\{([\p{L}\p{N}_-]{1,64})\}/gu;
const PARAM_NAME = /^[\p{L}\p{N}_-]{1,64}$/u;
/**
 * A scheme and a host written out, without placeholder, up to the path. A value is encoded and can
 * only land after this, so it cannot change which site is opened.
 */
const WEB_URL_START = /^https?:\/\/[^/?#\\{}]+(?:[/?#]|$)/u;

type Fields = Readonly<Record<string, unknown>>;

function invalid(): LibraryError {
  return new LibraryError("This is not a valid library entry.");
}

/** An object with no other keys than `keys`. A missing one is refused by the field's own check. */
function fields(raw: unknown, keys: readonly string[]): Fields {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).some((key) => !keys.includes(key))) {
    throw invalid();
  }
  return raw as Fields;
}

function list<T>(raw: unknown, max: number, item: (value: unknown) => T): T[] {
  if (!Array.isArray(raw) || raw.length > max) {
    throw invalid();
  }
  return Array.from(raw as readonly unknown[], item);
}

function text(raw: unknown): string {
  if (typeof raw !== "string") {
    throw invalid();
  }
  return raw;
}

function filled(raw: unknown): string {
  const value = text(raw);
  if (value.trim() === "") {
    throw invalid();
  }
  return value;
}

/** A short one-line label. `__proto__` would not stay a key in the record of reads or values. */
function label(raw: unknown): string {
  const value = filled(raw);
  if (value.length > MAX_NAME_CHARS || value === "__proto__" || /\p{Cc}/u.test(value)) {
    throw invalid();
  }
  return value;
}

function oneOf<T extends string>(raw: unknown, allowed: readonly T[]): T {
  const found = allowed.find((item) => item === raw);
  if (found === undefined) {
    throw invalid();
  }
  return found;
}

function webUrl(raw: unknown): string {
  const value = text(raw);
  // Spaces and controls are dropped by URL parsers, which would move where the host ends.
  if (!WEB_URL_START.test(value) || /[\s\p{Cc}]/u.test(value)) {
    throw invalid();
  }
  let url: URL;
  try {
    url = new URL(value.replace(PLACEHOLDER, "x"));
  } catch {
    throw invalid();
  }
  if (url.username !== "" || url.password !== "") {
    throw invalid();
  }
  return value;
}

function origin(raw: unknown): string {
  const value = text(raw);
  if (!/^https?:/u.test(value) || !URL.canParse(value) || new URL(value).origin !== value) {
    throw invalid();
  }
  return value;
}

function target(raw: unknown): Target {
  const { role, name, within, frame, row } = fields(raw, ["role", "name", "within", "frame", "row"]);
  return {
    role: filled(role),
    name: filled(name),
    within: list(within, MAX_WITHIN, text),
    frame: origin(frame),
    ...(row === undefined ? {} : { row: filled(row) }),
  };
}

function optionalTarget(raw: unknown): Target | null {
  return raw === null ? null : target(raw);
}

function sensitive(raw: unknown): { sensitive?: true } {
  if (raw === undefined) {
    return {};
  }
  if (raw !== true) {
    throw invalid();
  }
  return { sensitive: true };
}

/** The fields each step may have besides `do`. */
const STEP_FIELDS: Readonly<Record<StepDo, readonly string[]>> = {
  open: ["url"],
  back: [],
  scroll: ["direction"],
  click: ["target", "sensitive"],
  type: ["target", "text", "sensitive"],
  select: ["target", "value", "sensitive"],
  press: ["target", "key"],
  read: ["target", "as"],
  expect: ["text"],
};

function step(raw: unknown): LibraryStep {
  if (typeof raw !== "object" || raw === null) {
    throw invalid();
  }
  const kind = oneOf((raw as Fields).do, Object.keys(STEP_FIELDS) as StepDo[]);
  const data = fields(raw, ["do", ...STEP_FIELDS[kind]]);
  switch (kind) {
    case "open":
      return { do: kind, url: webUrl(data.url) };
    case "back":
      return { do: kind };
    case "scroll":
      return { do: kind, direction: oneOf(data.direction, ["up", "down"]) };
    case "click":
      return { do: kind, target: target(data.target), ...sensitive(data.sensitive) };
    case "type":
      return { do: kind, target: target(data.target), text: text(data.text), ...sensitive(data.sensitive) };
    case "select":
      return { do: kind, target: target(data.target), value: text(data.value), ...sensitive(data.sensitive) };
    case "press":
      return { do: kind, target: optionalTarget(data.target), key: oneOf(data.key, KEYS) };
    case "read":
      return { do: kind, target: optionalTarget(data.target), as: label(data.as) };
    case "expect":
      return { do: kind, text: filled(data.text) };
  }
}

function param(raw: unknown): Entry["params"][number] {
  const data = fields(raw, ["name", "default"]);
  const name = label(data.name);
  if (!PARAM_NAME.test(name)) {
    throw invalid();
  }
  return data.default === undefined ? { name } : { name, default: text(data.default) };
}

/** A checked copy of a library entry. Throws {@link LibraryError}. */
export function parseEntry(json: unknown): Entry {
  // The version first: a later format is reported as such, not as a broken file.
  if (typeof json === "object" && json !== null && "version" in json && json.version !== 1) {
    throw new LibraryError("This entry was made by another version of Chipper.");
  }
  const data = fields(json, ["version", "name", "kind", "description", "params", "needsUser", "steps"]);
  const params = list(data.params, MAX_PARAMS, param);
  if (data.version !== 1 || typeof data.needsUser !== "boolean" || new Set(params.map((p) => p.name)).size !== params.length) {
    throw invalid();
  }
  return {
    version: 1,
    name: label(data.name),
    kind: oneOf(data.kind, ["action", "test"]),
    description: text(data.description),
    params,
    needsUser: data.needsUser,
    steps: list(data.steps, MAX_STEPS, step),
  };
}

/** A checked copy of a stored run result. Throws {@link LibraryError}. */
export function parseRunResult(json: unknown): RunResult {
  const data = fields(json, ["status", "step", "reason", "reads", "at"]);
  if (typeof data.reads !== "object" || data.reads === null || Array.isArray(data.reads)) {
    throw invalid();
  }
  if (data.step !== undefined && !Number.isSafeInteger(data.step)) {
    throw invalid();
  }
  return {
    status: oneOf(data.status, ["passed", "failed", "refused", "sign-in"]),
    ...(data.step === undefined ? {} : { step: data.step as number }),
    ...(data.reason === undefined ? {} : { reason: text(data.reason) }),
    reads: Object.fromEntries(Object.entries(data.reads).map(([as, read]) => [label(as), text(read)])),
    at: text(data.at),
  };
}

/**
 * The step with each `{name}` replaced in `url` (encoded), `text`, `value` and the target's `row`.
 * A value is not expanded again. Throws {@link LibraryError} when a value is missing.
 */
export function fill(step: LibraryStep, values: Readonly<Record<string, string>>): LibraryStep {
  const put = (template: string, encode: (value: string) => string = (value) => value): string =>
    template.replace(PLACEHOLDER, (_, name: string) => {
      const value = Object.hasOwn(values, name) ? values[name] : undefined;
      if (value === undefined) {
        throw new LibraryError(`No value for \`${name}\`.`);
      }
      return encode(value);
    });
  const inRow = (found: Target): Target => (found.row === undefined ? found : { ...found, row: put(found.row) });
  switch (step.do) {
    case "open":
      return { ...step, url: put(step.url, encodeValue) };
    case "back":
    case "scroll":
      return step;
    case "click":
      return { ...step, target: inRow(step.target) };
    case "type":
      return { ...step, target: inRow(step.target), text: put(step.text) };
    case "select":
      return { ...step, target: inRow(step.target), value: put(step.value) };
    case "press":
    case "read":
      return { ...step, target: step.target === null ? null : inRow(step.target) };
    case "expect":
      return { ...step, text: put(step.text) };
  }
}

function encodeValue(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch (cause) {
    // A lone surrogate has no encoding.
    throw new LibraryError("A value cannot be put in an address.", { cause });
  }
}
