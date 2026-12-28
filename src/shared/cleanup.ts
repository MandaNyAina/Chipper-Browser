/**
 * Turns what was recorded into what is saved: steps are removed, and values become parameters.
 * Nothing else can be done here, whoever proposes it: the user, or a model that read hostile pages.
 * Pure.
 *
 * A proposal says where and which text, never what to put there. What does not fit exactly throws a
 * {@link LibraryError}, and the steps stay as they were recorded.
 */

import { decide } from "./agent-policy";
import type { ActionFacts } from "./agent-types";
import { isAccountHost } from "./agent-config";
import {
  type Entry, entryVersion, escapeTemplate, fill, isParamName, LibraryError, type LibraryStep, MAX_NAME_CHARS, MAX_PARAMS, MAX_STEPS, parseEntry,
  isFixed, putsValueInPath, type RequestStep, templateParts,
} from "./library";
import { fieldsOf as requestFields, RequestError, withParam as withRequestParam } from "./request";

/**
 * `part`, as it reads in a field of a step, becomes `{name}`, everywhere in that field. In a request,
 * `field` is a pointer to a value and `part` is all of it.
 */
export interface ParamChoice {
  /** The index of the step, in what was recorded. */
  readonly step: number;
  readonly field: string;
  readonly part: string;
  readonly name: string;
}

export interface Cleanup {
  /** Indexes in what was recorded. */
  readonly drop: readonly number[];
  readonly params: readonly ParamChoice[];
  readonly name: string;
  readonly description: string;
}

/** What the user chose on the save screen. */
export interface SaveChoices {
  readonly drop: readonly number[];
  readonly params: readonly ParamChoice[];
  /** The steps whose row is told by one of its cells. */
  readonly rows: readonly { readonly step: number; readonly column: string }[];
  /** The parameters saved without the recorded value. */
  readonly cleared: readonly string[];
  /** The clicks saved as the write they sent, in place of the click. */
  readonly requests?: readonly number[];
}

export type Params = Entry["params"];

export const MAX_DESCRIPTION_CHARS = 2000;
/** The most that can be typed in one step. */
const MAX_PART_CHARS = 64 * 1024;
/** A pointer into a body is made of the names of its fields. */
const MAX_FIELD_CHARS = 2000;

const URL_PARTS = /^(https?:\/\/[^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/su;
/** What separates the parts of an address: encoded in a value, it no longer does. */
const URL_MARKS = /[/\\?#&=;]/u;

const NOT_THERE = "This text is not in the step.";
const NOT_A_VALUE = "Only an address, a text, a choice or a row can hold a parameter.";
const NOT_WHOLE = "In a request, only a whole value can be a parameter.";
const LOST_ANSWER = "A later step sends a value of the answer of a step that was removed. Remove that one too.";
const NOT_ONE_VALUE = "Choose one value of the address, without any of / ? # & = ;";
const BAD_NAME = "Name the parameter with letters, digits, - and _ only.";
const TWO_VALUES = "This parameter already stands for another value. Choose another name.";
const NO_OPEN = "The first step must open a page.";
const BAD_PROPOSAL = "This is not a valid choice of steps and parameters.";

type Fields = Readonly<Record<string, unknown>>;

// ---------------------------------------------------------------- applying

function putIn(template: string, part: string, name: string): string {
  return templateParts(template)
    .map(({ text, isParam }) => (isParam ? `{${text}}` : text.split(part).map(escapeTemplate).join(`{${name}}`)))
    .join("");
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new LibraryError(NOT_ONE_VALUE); // Half of an encoded character.
  }
}

/** The address with its parameter, and the value that gives back the recorded address once encoded. */
function putInUrl(url: string, part: string, name: string): { template: string; value: string } {
  const [, site = "", path = "", query = "", hash = ""] = URL_PARTS.exec(url) ?? [];
  // `+` is a space in a query, and a plus sign elsewhere.
  const isSpaced = part.includes("+");
  const put = (section: string): string => {
    const result = putIn(section, part, name);
    if (result !== section) {
      // The text around must not be left with half of a character either.
      templateParts(result).filter(({ isParam }) => !isParam).forEach(({ text }) => decoded(text));
    }
    return result;
  };
  const template = isSpaced ? `${site}${path}${put(query)}${hash}` : `${site}${put(path)}${put(query)}${put(hash)}`;
  if (template !== url && URL_MARKS.test(part)) {
    throw new LibraryError(NOT_ONE_VALUE);
  }
  return { template, value: decoded(isSpaced ? part.replaceAll("+", " ") : part) };
}

function withParamInRequest(step: RequestStep, { field, part, name }: ParamChoice): { step: LibraryStep; value: string } {
  const value = requestFields(step.request).find(({ at }) => at === field)?.value;
  if (value === undefined || typeof value === "object") {
    throw new LibraryError(NOT_A_VALUE);
  }
  if (String(value) !== part) {
    throw new LibraryError(NOT_WHOLE);
  }
  try {
    const made = withRequestParam(step.request, field, name);
    return { step: { ...step, request: made.spec }, value: made.value };
  } catch (error) {
    throw error instanceof RequestError ? new LibraryError(error.message) : error;
  }
}

/** Whether a request sends an answer that no step before it reads any more. */
function losesAnswer(steps: readonly LibraryStep[]): boolean {
  const known = new Set<string>();
  return steps.some((step) => {
    if (step.do !== "request") {
      return false;
    }
    const isLost = step.request.holes.some((hole) => "value" in hole && hole.value.ref === "answer" && !known.has(hole.value.name));
    step.extract.forEach(({ as }) => known.add(as));
    return isLost;
  });
}

function withParam(step: LibraryStep, choice: ParamChoice): { step: LibraryStep; value: string } {
  if (step.do === "request") {
    return withParamInRequest(step, choice);
  }
  const { field, part, name } = choice;
  const put = (template: string): string => {
    const result = putIn(template, part, name);
    if (result === template) {
      throw new LibraryError(NOT_THERE);
    }
    return result;
  };
  if (field === "row" && "target" in step && step.target?.row !== undefined) {
    return { step: { ...step, target: { ...step.target, row: put(step.target.row) } }, value: part };
  }
  if (field === "text" && (step.do === "type" || step.do === "expect")) {
    return { step: { ...step, text: put(step.text) }, value: part };
  }
  if (field === "value" && step.do === "select") {
    return { step: { ...step, value: put(step.value) }, value: part };
  }
  if (field === "url" && step.do === "open") {
    const { template, value } = putInUrl(step.url, part, name);
    if (template === step.url) {
      throw new LibraryError(NOT_THERE);
    }
    return { step: { ...step, url: template }, value };
  }
  throw new LibraryError(NOT_A_VALUE);
}

/**
 * The steps left once the proposal is applied, and the parameters they need. Each has the recorded
 * value as its default, so that a run without any value does what was recorded.
 */
export function applyCleanup(steps: readonly LibraryStep[], { drop, params: choices }: Pick<Cleanup, "drop" | "params">): { steps: LibraryStep[]; params: Params } {
  const dropped = new Set(drop);
  if (dropped.size !== drop.length || drop.some((index) => !Object.hasOwn(steps, index))) {
    throw new LibraryError(BAD_PROPOSAL);
  }
  const result = [...steps];
  const values = new Map<string, string>();
  for (const choice of choices) {
    const step = result[choice.step];
    if (step === undefined || dropped.has(choice.step) || choice.part === "") {
      throw new LibraryError(choice.part === "" ? NOT_THERE : BAD_PROPOSAL);
    }
    if (!isParamName(choice.name)) {
      throw new LibraryError(BAD_NAME);
    }
    const changed = withParam(step, choice);
    if ((values.get(choice.name) ?? changed.value) !== changed.value) {
      throw new LibraryError(TWO_VALUES);
    }
    values.set(choice.name, changed.value);
    result[choice.step] = changed.step;
  }
  const left = result.filter((_step, index) => !dropped.has(index));
  if (left[0]?.do !== "open") {
    throw new LibraryError(NO_OPEN);
  }
  if (losesAnswer(left)) {
    throw new LibraryError(LOST_ANSWER);
  }
  const params = Array.from(values, ([name, value]) => ({ name, default: value }));
  // As it will be read back: the last word is the file format's.
  const entry = parseEntry({ version: entryVersion(left), name: "check", kind: "action", description: "", params, needsUser: false, steps: left }, { forPreview: left.some((step) => step.do === "type" && step.account === true) });
  return { steps: [...entry.steps], params: entry.params };
}

/**
 * The indexes of the `open` and `request` steps that ask the user on every run, as {@link decide} will
 * tell. The sites a click or a redirection leads to are not known here: one of these may then not ask.
 */
export function stepsThatAsk(steps: readonly LibraryStep[], params: Params, accounts: readonly string[]): number[] {
  const values = Object.fromEntries(params.map(({ name, default: value }) => [name, value ?? "x"]));
  const visited: string[] = [];
  const answered: string[] = [];
  let page: string | null = null;
  const factsOf = (): Omit<ActionFacts, "kind" | "targetUrl"> => ({
    pageUrl: null, element: null, key: null,
    visitedOrigins: visited,
    taintedOrigins: [...visited, ...answered].filter((one) => isAccountHost(new URL(one).hostname, accounts)),
    accounts, modelFlaggedSensitive: false, total: null, totalUnknown: true, request: null, input: null, place: "alone", allowLoopback: true,
  });
  return steps.flatMap((step, index) => {
    if (step.do === "request") {
      const spec = filledOr(step, values).request;
      const { verdict } = decide({
        ...factsOf(), kind: "request", pageUrl: page, targetUrl: spec.url,
        // At best: the page may not send it, or not yet, and then the user is asked too.
        request: { spec, fingerprint: "", wasSeen: true, unseen: [], answers: "", pageValues: "" },
      });
      answered.push(new URL(spec.url).origin);
      return verdict === "ask" ? [index] : [];
    }
    if (step.do !== "open") {
      return [];
    }
    let url: string;
    try {
      const filled = fill(step, values);
      url = filled.do === "open" ? filled.url : step.url;
    } catch {
      return [index]; // This value cannot be put there, but another can.
    }
    const { origin } = new URL(url);
    const { verdict } = decide({
      ...factsOf(), kind: "open_url", targetUrl: url,
      // A fixed address is opened without that question, as the replay does.
      visitedOrigins: isFixed(step.url) ? [...visited, origin] : visited,
      // As the replay does.
      modelFlaggedSensitive: putsValueInPath(step.url) && !visited.includes(origin),
    });
    visited.push(origin);
    page = url;
    return verdict === "ask" ? [index] : [];
  });
}

/** As it is in the file when a value does not fit: the names in it are the same. */
function filledOr(step: RequestStep, values: Readonly<Record<string, string>>): RequestStep {
  try {
    const filled = fill(step, values);
    return filled.do === "request" ? filled : step;
  } catch {
    return step;
  }
}

// ---------------------------------------------------------------- parsing

function invalid(): LibraryError {
  return new LibraryError(BAD_PROPOSAL);
}

function fieldsOf(raw: unknown, keys: readonly string[]): Fields {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).some((key) => !keys.includes(key))) {
    throw invalid();
  }
  return raw as Fields;
}

function listOf<T>(raw: unknown, max: number, item: (value: unknown) => T): T[] {
  if (!Array.isArray(raw) || raw.length > max) {
    throw invalid();
  }
  return Array.from(raw as readonly unknown[], item);
}

function textOf(raw: unknown, max: number): string {
  if (typeof raw !== "string" || raw.length > max) {
    throw invalid();
  }
  return raw;
}

function lineOf(raw: unknown): string {
  const text = textOf(raw, MAX_NAME_CHARS);
  if (/\p{Cc}/u.test(text)) {
    throw invalid();
  }
  return text;
}

function indexOf(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw >= MAX_STEPS) {
    throw invalid();
  }
  return raw;
}

function dropOf(raw: unknown): number[] {
  return listOf(raw, MAX_STEPS, indexOf);
}

function paramsOf(raw: unknown): ParamChoice[] {
  return listOf(raw, MAX_PARAMS, (one) => {
    const { step, field, part, name } = fieldsOf(one, ["step", "field", "part", "name"]);
    return { step: indexOf(step), field: textOf(field, MAX_FIELD_CHARS), part: textOf(part, MAX_PART_CHARS), name: lineOf(name) };
  });
}

/** A checked copy of what the model proposed. Only its shape: {@link applyCleanup} does the rest. */
export function parseCleanup(raw: unknown): Cleanup {
  const { drop, params, name, description } = fieldsOf(raw, ["drop", "params", "name", "description"]);
  return { drop: dropOf(drop), params: paramsOf(params), name: lineOf(name), description: textOf(description, MAX_DESCRIPTION_CHARS) };
}

/** A checked copy of what the save screen sent. A missing field is an empty one. */
export function parseChoices(raw: unknown): SaveChoices {
  const { drop = [], params = [], rows = [], cleared = [], requests } = fieldsOf(raw, ["drop", "params", "rows", "cleared", "requests"]);
  return {
    drop: dropOf(drop),
    params: paramsOf(params),
    rows: listOf(rows, MAX_STEPS, (one) => {
      const { step, column } = fieldsOf(one, ["step", "column"]);
      return { step: indexOf(step), column: textOf(column, MAX_DESCRIPTION_CHARS) };
    }),
    cleared: listOf(cleared, MAX_PARAMS, lineOf),
    ...(requests === undefined ? {} : { requests: dropOf(requests) }),
  };
}
