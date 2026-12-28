/**
 * The format of a library entry (a recorded action or test) and of its last run.
 *
 * Library files can be copied between machines, so they are hostile input: parsed field by field
 * into a fresh copy, and anything unknown is refused. An entry holds no authorization. Errors never
 * repeat the data they refuse.
 */

import { KEYS, type Key } from "./keys";
import { fillRequest, parseRequest, RequestError, type RequestSpec } from "./request";

export type StepDo = "open" | "back" | "scroll" | "click" | "type" | "select" | "press" | "read" | "expect" | "request";

/** An element described so that it can be found again. `frame` is the origin of its frame. */
export interface Target {
  readonly role: string;
  readonly name: string;
  readonly within: readonly string[];
  readonly frame: string;
  /** The whole text of its row or, with `column`, of one cell of it. */
  readonly row?: string;
  /** The header of the column of that cell, or its index from 0. */
  readonly column?: string;
}

export type LibraryStep =
  | { readonly do: "open"; readonly url: string }
  | { readonly do: "back" }
  | { readonly do: "scroll"; readonly direction: "up" | "down" }
  | { readonly do: "click"; readonly target: Target; readonly sensitive?: true; readonly popup?: true }
  /** `account`: `text` is the name of a test account value, which the browser is given at each run. */
  | { readonly do: "type"; readonly target: Target; readonly text: string; readonly sensitive?: true; readonly account?: true }
  | { readonly do: "select"; readonly target: Target; readonly value: string; readonly sensitive?: true }
  | { readonly do: "press"; readonly target: Target | null; readonly key: Key; readonly popup?: true }
  /** `settled`: once its text stopped changing. */
  | { readonly do: "read"; readonly target: Target | null; readonly as: string; readonly settled?: true }
  | { readonly do: "expect"; readonly text: string }
  | RequestStep;

/** A request sent from the page. Its secrets are references: what a file holds is only where to find them. */
export interface RequestStep {
  readonly do: "request";
  readonly request: RequestSpec;
  /** What the site gave when it was recorded: another kind of answer is not what is to be read. */
  readonly answer: "json" | "html" | "text";
  /** The values read in the answer. Without any, the whole answer is read: see {@link readNames}. */
  readonly extract: readonly { readonly path: string; readonly as: string }[];
  /** Absent: {@link DEFAULT_ANSWER_MS}, and no marker. */
  readonly stream?: { readonly endMarker: string | null; readonly timeoutMs: number };
}

export interface Entry {
  /** 2 only when a step needs it: see {@link entryVersion}. */
  readonly version: 1 | 2;
  readonly name: string;
  readonly kind: "action" | "test";
  readonly description: string;
  readonly params: readonly { readonly name: string; readonly default?: string }[];
  readonly needsUser: boolean;
  readonly steps: readonly LibraryStep[];
  /** The size of the page it was recorded at. Chipper Agent Browser only. */
  readonly viewport?: Viewport;
}

/** In CSS pixels. */
export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export const VIEWPORT_LIMITS = { width: [320, 2560], height: [480, 2000] } as const;

/** Of a value of a test account, such as `client.password`. No brace: it is no template. */
const ACCOUNT_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}._-]{0,63})$/u;

export function isAccountName(name: string): boolean {
  return ACCOUNT_NAME.test(name);
}

export function isViewport({ width, height }: { readonly width: unknown; readonly height: unknown }): boolean {
  const isWithin = (value: unknown, [min, max]: readonly [number, number]): boolean => Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
  return isWithin(width, VIEWPORT_LIMITS.width) && isWithin(height, VIEWPORT_LIMITS.height);
}

export interface ParseOptions {
  /** Also what only Chipper Agent Browser writes: a size, and test accounts. Refused elsewhere. */
  readonly forPreview?: boolean;
}

export interface RunResult {
  /** `partial`: the last answer stopped before the site said that it was over. */
  readonly status: "passed" | "failed" | "refused" | "sign-in" | "partial";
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

export const MAX_STEPS = 200;
export const MAX_PARAMS = 50;
/** Most zones a target may be described with. */
export const MAX_WITHIN = 20;
/** Entry names and the names reads are stored under. */
export const MAX_NAME_CHARS = 200;
/** The values read in one answer, and the length of a path to one or of the marker that ends it. */
export const MAX_EXTRACTS = 20;
const MAX_EXTRACT_CHARS = 200;
/** How long a request may take. */
export const DEFAULT_ANSWER_MS = 60_000;
export const MIN_ANSWER_MS = 1000;
export const MAX_ANSWER_MS = 300_000;
/** What a whole answer is read under. */
const WHOLE_ANSWER = "answer";

/** `{{` and `}}` are literal braces, `{name}` is a placeholder; any other brace is plain text. */
const TEMPLATE = /\{\{|\}\}|\{([\p{L}\p{N}_-]{1,64})\}/gu;
/** A path segment a URL parser resolves instead of keeping. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/iu;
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

/** The text with its braces unescaped and each placeholder replaced. */
function render(template: string, value: (name: string) => string): string {
  return template.replace(TEMPLATE, (token, name: string | undefined) => (name === undefined ? token.slice(1) : value(name)));
}

function placeholders(template: string): string[] {
  return Array.from(template.matchAll(TEMPLATE), (match) => match[1]).filter((name) => name !== undefined);
}

/** A template cut in literal texts, as they read, and placeholders, by their name. */
export function templateParts(template: string): { readonly text: string; readonly isParam: boolean }[] {
  const parts: { text: string; isParam: boolean }[] = [];
  const add = (text: string): void => {
    const last = parts.at(-1);
    if (last?.isParam === false) {
      last.text += text;
    } else if (text !== "") {
      parts.push({ text, isParam: false });
    }
  };
  let end = 0;
  for (const match of template.matchAll(TEMPLATE)) {
    add(template.slice(end, match.index));
    end = match.index + match[0].length;
    if (match[1] === undefined) {
      add(match[0].slice(1));
    } else {
      parts.push({ text: match[1], isParam: true });
    }
  }
  add(template.slice(end));
  return parts;
}

/** Whether a value of an address goes before its query: there it chooses the page. */
export function putsValueInPath(template: string): boolean {
  return placeholders(template.split(/[?#]/u, 1)[0] ?? "").length > 0;
}

/** An address written whole in the file: nothing is put into it when it is opened. */
export function isFixed(template: string): boolean {
  return placeholders(template).length === 0;
}

export function isParamName(name: string): boolean {
  return PARAM_NAME.test(name) && name !== "__proto__";
}

/** The parameters a step takes. */
function paramsIn(step: LibraryStep): string[] {
  const inRequest = step.do === "request" ? step.request.holes.flatMap((hole) => ("param" in hole ? [hole.param] : [])) : [];
  return [...templates(step).flatMap(placeholders), ...inRequest];
}

/** The fields of a step that `fill` renders. */
function templates(step: LibraryStep): string[] {
  const row = "target" in step && step.target?.row !== undefined ? [step.target.row] : [];
  switch (step.do) {
    case "open":
      return [step.url];
    case "type":
    case "expect":
      return [...row, step.text];
    case "select":
      return [...row, step.value];
    default:
      return row;
  }
}

/** Writes `text` so that `fill` gives it back as it is: what a recorder must store. */
export function escapeTemplate(text: string): string {
  return text.replace(/[{}]/gu, "$&$&");
}

function webUrl(raw: unknown): string {
  const value = text(raw);
  // Spaces and controls are dropped by URL parsers, which would move where the host ends.
  if (!WEB_URL_START.test(value) || /[\s\p{Cc}]/u.test(value)) {
    throw invalid();
  }
  let url: URL;
  try {
    url = new URL(render(value, () => "x"));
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
  const { role, name, within, frame, row, column } = fields(raw, ["role", "name", "within", "frame", "row", "column"]);
  if (column !== undefined && row === undefined) {
    throw invalid();
  }
  return {
    role: filled(role),
    name: filled(name),
    within: list(within, MAX_WITHIN, text),
    frame: origin(frame),
    ...(row === undefined ? {} : { row: filled(row) }),
    ...(column === undefined ? {} : { column: filled(column) }),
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

/** Set on a click or a key that opened a tab, which the next steps are on. */
function popup(raw: unknown): { popup?: true } {
  if (raw === undefined) {
    return {};
  }
  if (raw !== true) {
    throw invalid();
  }
  return { popup: true };
}

/** The fields each step may have besides `do`. */
const STEP_FIELDS: Readonly<Record<StepDo, readonly string[]>> = {
  open: ["url"],
  back: [],
  scroll: ["direction"],
  click: ["target", "sensitive", "popup"],
  type: ["target", "text", "sensitive", "account"],
  select: ["target", "value", "sensitive"],
  press: ["target", "key", "popup"],
  read: ["target", "as", "settled"],
  expect: ["text"],
  request: ["request", "answer", "extract", "stream"],
};

function account(raw: unknown, name: unknown, forPreview: boolean): { account?: true } {
  if (raw === undefined) {
    return {};
  }
  if (raw !== true || !forPreview || !isAccountName(text(name))) {
    throw invalid();
  }
  return { account: true };
}

function viewport(raw: unknown): Viewport {
  const { width, height } = fields(raw, ["width", "height"]);
  if (!isViewport({ width, height })) {
    throw invalid();
  }
  return { width: width as number, height: height as number };
}

function step(raw: unknown, forPreview: boolean): LibraryStep {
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
      return { do: kind, target: target(data.target), ...sensitive(data.sensitive), ...popup(data.popup) };
    case "type":
      return { do: kind, target: target(data.target), text: text(data.text), ...sensitive(data.sensitive), ...account(data.account, data.text, forPreview) };
    case "select":
      return { do: kind, target: target(data.target), value: text(data.value), ...sensitive(data.sensitive) };
    case "press":
      return { do: kind, target: optionalTarget(data.target), key: oneOf(data.key, KEYS), ...popup(data.popup) };
    case "read":
      if (data.settled !== undefined && data.settled !== true) {
        throw invalid();
      }
      return { do: kind, target: optionalTarget(data.target), as: label(data.as), ...(data.settled === true ? { settled: true } : {}) };
    case "expect":
      return { do: kind, text: filled(data.text) };
    case "request":
      return requestStep(data);
  }
}

function short(raw: unknown): string {
  const value = text(raw);
  if (value === "" || value.length > MAX_EXTRACT_CHARS) {
    throw invalid();
  }
  return value;
}

function requestStep(data: Fields): RequestStep {
  const answer = oneOf(data.answer, ["json", "html", "text"]);
  const extract = list(data.extract, MAX_EXTRACTS, (raw) => {
    const { path, as } = fields(raw, ["path", "as"]);
    return { path: short(path), as: label(as) };
  });
  if (answer !== "json" && extract.length > 0) {
    throw invalid();
  }
  return { do: "request", request: requestOf(data.request), answer, extract, ...(data.stream === undefined ? {} : { stream: streamOf(data.stream) }) };
}

function requestOf(raw: unknown): RequestSpec {
  try {
    return parseRequest(raw);
  } catch (error) {
    throw error instanceof RequestError ? invalid() : error;
  }
}

function streamOf(raw: unknown): NonNullable<RequestStep["stream"]> {
  const { endMarker, timeoutMs } = fields(raw, ["endMarker", "timeoutMs"]);
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < MIN_ANSWER_MS || timeoutMs > MAX_ANSWER_MS) {
    throw invalid();
  }
  return { endMarker: endMarker === null ? null : short(endMarker), timeoutMs };
}

/** The oldest version that can hold these steps, so that an older Chipper still reads what it can. */
export function entryVersion(steps: readonly LibraryStep[]): Entry["version"] {
  return steps.some((one) => one.do === "request" || (one.do === "read" && one.settled === true)) ? 2 : 1;
}

/** `name`, or the first of `name (2)`, `name (3)`... that is not used. */
export function unusedName(name: string, used: ReadonlySet<string>): string {
  let result = name;
  for (let count = 2; used.has(result); count++) {
    result = `${name} (${String(count)})`;
  }
  return result;
}

/** What each step reads under. A whole answer has no name in the file: it gets one that no other read has. */
export function readNames(steps: readonly LibraryStep[]): string[][] {
  const written = steps.map((one) => (one.do === "read" ? [one.as] : one.do === "request" ? one.extract.map(({ as }) => as) : []));
  const used = new Set(written.flat());
  return steps.map((one, index) => {
    if (one.do !== "request" || one.extract.length > 0) {
      return written[index] ?? [];
    }
    const name = unusedName(WHOLE_ANSWER, used);
    used.add(name);
    return [name];
  });
}

/** What only version 2 has: names that are each used once, and answers used after they are read. */
function checkAnswers(steps: readonly LibraryStep[], kind: Entry["kind"]): void {
  const names = readNames(steps).flat();
  if (new Set(names).size < names.length || (kind === "test" && steps.some((one) => one.do === "request"))) {
    throw invalid();
  }
  const extracted = new Set<string>();
  for (const one of steps) {
    if (one.do !== "request") {
      continue;
    }
    const isKnown = one.request.holes.every((hole) => !("value" in hole) || hole.value.ref !== "answer" || extracted.has(hole.value.name));
    if (!isKnown) {
      throw invalid();
    }
    one.extract.forEach(({ as }) => extracted.add(as));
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
export function parseEntry(json: unknown, { forPreview = false }: ParseOptions = {}): Entry {
  // The version first: a later format is reported as such, not as a broken file.
  if (typeof json === "object" && json !== null && "version" in json && json.version !== 1 && json.version !== 2) {
    throw new LibraryError("This entry was made by another version of Chipper.");
  }
  const data = fields(json, ["version", "name", "kind", "description", "params", "needsUser", "steps", ...(forPreview ? ["viewport"] : [])]);
  const params = list(data.params, MAX_PARAMS, param);
  const { version } = data;
  if ((version !== 1 && version !== 2) || typeof data.needsUser !== "boolean" || new Set(params.map((p) => p.name)).size !== params.length) {
    throw invalid();
  }
  const steps = list(data.steps, MAX_STEPS, (one) => step(one, forPreview));
  const declared = new Set(params.map((p) => p.name));
  if (!steps.flatMap(paramsIn).every((name) => declared.has(name)) || version < entryVersion(steps)) {
    throw invalid();
  }
  const kind = oneOf(data.kind, ["action", "test"]);
  // Version 1 has files with two reads under one name: a replay refuses them, and they can still be seen.
  if (version === 2) {
    checkAnswers(steps, kind);
  }
  return {
    version,
    name: label(data.name),
    kind,
    description: text(data.description),
    params,
    needsUser: data.needsUser,
    steps,
    ...(data.viewport === undefined ? {} : { viewport: viewport(data.viewport) }),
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
    status: oneOf(data.status, ["passed", "failed", "refused", "sign-in", "partial"]),
    ...(data.step === undefined ? {} : { step: data.step as number }),
    ...(data.reason === undefined ? {} : { reason: text(data.reason) }),
    reads: Object.fromEntries(Object.entries(data.reads).map(([as, read]) => [label(as), text(read)])),
    at: text(data.at),
  };
}

/**
 * The step with its templates rendered: `url` (values encoded), `text`, `value`, the target's `row`
 * and the parameters of a request. A value is not expanded again. Throws {@link LibraryError} when a value is missing, when it
 * would leave an expected text or a row blank, or when it would change an address's path.
 */
export function fill(step: LibraryStep, values: Readonly<Record<string, string>>): LibraryStep {
  const valueOf = (name: string): string => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (value === undefined) {
      throw new LibraryError(`No value for \`${name}\`.`);
    }
    return value;
  };
  const put = (template: string): string => render(template, valueOf);
  // Blank would match any page or any row.
  const putFilled = (template: string): string => {
    const result = put(template);
    if (result.trim() === "") {
      throw new LibraryError("A value is empty where a text is needed.");
    }
    return result;
  };
  const inRow = (found: Target): Target => (found.row === undefined ? found : { ...found, row: putFilled(found.row) });
  switch (step.do) {
    case "open":
      return { ...step, url: fillUrl(step.url, valueOf) };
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
      return { ...step, text: putFilled(step.text) };
    case "request":
      return { ...step, request: filledRequest(step, valueOf) };
  }
}

function filledRequest(step: RequestStep, valueOf: (name: string) => string): RequestSpec {
  const values = Object.fromEntries(paramsIn(step).map((name) => [name, valueOf(name)]));
  try {
    return fillRequest(step.request, values);
  } catch (error) {
    // Its message quotes nothing.
    throw error instanceof RequestError ? new LibraryError(error.message) : error;
  }
}

function fillUrl(template: string, valueOf: (name: string) => string): string {
  const encoded = (name: string): string => {
    try {
      return encodeURIComponent(valueOf(name));
    } catch (error) {
      // A lone surrogate has no encoding.
      throw error instanceof LibraryError ? error : new LibraryError("A value cannot be put in an address.");
    }
  };
  const end = template.search(/[?#]/u);
  const path = end === -1 ? template : template.slice(0, end);
  // URL parsers take `\` for `/`. A placeholder holds neither, so it is never cut.
  const filledPath = path
    .split(/([/\\])/u)
    .map((segment) => {
      const result = render(segment, encoded);
      if (placeholders(segment).length > 0 && DOT_SEGMENT.test(result)) {
        throw new LibraryError("A value would change the path of an address.");
      }
      return result;
    })
    .join("");
  return filledPath + render(template.slice(path.length), encoded);
}
