/**
 * Saving a task: from its trace and the user's choices, what the save screen shows and the library
 * entry. The page and the model only say what to remove and which values to name: the steps always
 * are those of the trace. Pure.
 */

import { applyCleanup, type Cleanup, opensThatAsk, type Params, type SaveChoices } from "../../shared/cleanup";
import { type Entry, escapeTemplate, LibraryError, type LibraryStep, type Target, templateParts } from "../../shared/library";
import type { RowCell } from "../../shared/target";
import { holdsSecret, type Trace } from "../../shared/trace";
import { visible } from "./look";

type Rows = SaveChoices["rows"];

/** What the user wrote about the entry. */
export interface EntryLabels {
  readonly name: string;
  readonly kind: Entry["kind"];
  readonly description: string;
}

/** A value of a step that can hold a parameter. */
interface DraftValue {
  readonly field: "url" | "text" | "value" | "row";
  /** What is shown. A parameter is given by its name. */
  readonly parts: readonly { readonly text: string; readonly isParam: boolean }[];
  /** The text suggested for a parameter, exactly as it is in the step. `null` when nothing is left. */
  readonly part: string | null;
}

/** A step in words. */
export interface ShownStep {
  readonly label: string;
  readonly element: string | null;
  readonly where: string;
  readonly values: readonly Pick<DraftValue, "field" | "parts">[];
}

interface DraftStep extends ShownStep {
  readonly values: readonly DraftValue[];
  /** How the row is told: `chosen`, or as `recorded`, is a column; `null` is the whole row. */
  readonly row: { readonly recorded: string | null; readonly chosen: string | null; readonly columns: readonly { readonly column: string; readonly label: string; readonly text: string }[] } | null;
  readonly dropped: boolean;
  /** Opening this address may ask the user on every run. */
  readonly asks: boolean;
}

export interface Draft {
  readonly steps: readonly DraftStep[];
  readonly params: Params;
  readonly needsUser: boolean;
}

const NOT_A_ROW = "This column cannot tell the row.";
const SECRET = "This may hold a card number or a key, which is never saved.";
const NOT_FOR_MODEL = "A row or a check is for the user to change.";
const TOO_LONG = "There is too much in these steps to clean them up with AI.";
/** Of the steps sent to the model. */
const MAX_MODEL_CHARS = 100_000;

function targetOf(step: LibraryStep): Target | null {
  return "target" in step ? step.target : null;
}

/** The cells of the page that may be saved in place of the row, if the user chooses one. */
function cellsFor({ steps, rowCells }: Trace, index: number): RowCell[] {
  const step = steps[index];
  const target = step === undefined ? null : targetOf(step);
  if (target?.row === undefined) {
    return [];
  }
  return (rowCells[index] ?? []).filter(
    ({ column, text, isUnique }) => isUnique && column !== target.column && text.trim() !== "" && column.trim() !== "" && ![column, text].some(holdsSecret),
  );
}

/** The recorded steps, with the rows told as the user chose. */
function stepsWith(trace: Trace, rows: Rows): LibraryStep[] {
  if (trace.blocked !== null) {
    throw new LibraryError(trace.blocked);
  }
  const steps = [...trace.steps];
  for (const { step: index, column } of rows) {
    const step = steps[index];
    const cell = cellsFor(trace, index).find((one) => one.column === column);
    const target = step === undefined ? null : targetOf(step);
    if (step === undefined || target === null || cell === undefined) {
      throw new LibraryError(NOT_A_ROW);
    }
    steps[index] = { ...step, target: { ...target, row: escapeTemplate(cell.text), column } } as LibraryStep;
  }
  return steps;
}

function build(trace: Trace, choices: SaveChoices): { recorded: LibraryStep[]; steps: LibraryStep[]; params: Params } {
  const recorded = stepsWith(trace, choices.rows);
  const { steps, params } = applyCleanup(recorded, choices);
  const names = new Set(params.map(({ name }) => name));
  if (choices.cleared.some((name) => !names.has(name))) {
    throw new LibraryError("A parameter is no longer there.");
  }
  // An address is only read here as the text it stands for.
  if (params.some(({ name, default: value }) => [name, value ?? ""].some(holdsSecret))) {
    throw new LibraryError(SECRET);
  }
  return { recorded, steps, params: params.map((param) => (choices.cleared.includes(param.name) ? { name: param.name } : param)) };
}

/** The entry to save. Throws a {@link LibraryError} that tells the user why not. */
export function entryOf(trace: Trace, choices: SaveChoices, { name, kind, description }: EntryLabels): Entry {
  if (name.trim() === "") {
    throw new LibraryError("Enter a name.");
  }
  if ([name, description].some(holdsSecret)) {
    throw new LibraryError(SECRET);
  }
  const { steps, params } = build(trace, choices);
  return { version: 1, name: name.trim(), kind, description: description.trim(), params, needsUser: trace.needsUser, steps };
}

function labelOf(step: LibraryStep): string {
  switch (step.do) {
    case "open":
      return "Open";
    case "back":
      return "Go back";
    case "scroll":
      return `Scroll ${step.direction}`;
    case "click":
      return "Click";
    case "type":
      return "Type";
    case "select":
      return "Choose";
    case "press":
      return `Press ${step.key}`;
    case "read":
      return `Read ${step.target === null ? "the page" : "a part of the page"} as “${visible(step.as)}”`;
    case "expect":
      return "Check that the page shows";
  }
}

/** The last value of an address: of its query, else of its path. */
function lastValue(texts: readonly string[]): string | null {
  const rest = texts.join("\n").replace(/^https?:\/\/[^/?#\n]+/u, "");
  const inQuery = rest.match(/(?<=[?&][^=&#\n]*=)[^=&#;/\\?\n]+/gu)?.at(-1);
  return inQuery ?? rest.split(/[?#]/u, 1)[0]?.match(/[^/\\=&;\n]+/gu)?.at(-1) ?? null;
}

function valueOf(field: DraftValue["field"], template: string): DraftValue {
  const parts = templateParts(template);
  const texts = parts.filter(({ isParam }) => !isParam).map(({ text }) => text);
  const longest = texts.filter((text) => text.trim() !== "").sort((a, b) => b.length - a.length)[0] ?? null;
  return { field, parts: parts.map(({ text, isParam }) => ({ text: visible(text), isParam })), part: field === "url" ? lastValue(texts) : longest };
}

function valuesOf(step: LibraryStep): DraftValue[] {
  const row = targetOf(step)?.row;
  return [
    ...(step.do === "open" ? [valueOf("url", step.url)] : []),
    ...(step.do === "type" || step.do === "expect" ? [valueOf("text", step.text)] : []),
    ...(step.do === "select" ? [valueOf("value", step.value)] : []),
    ...(row === undefined ? [] : [valueOf("row", row)]),
  ];
}

function describe(step: LibraryStep): Pick<ShownStep, "label" | "element" | "where"> {
  const target = targetOf(step);
  return {
    label: labelOf(step),
    element: target === null ? null : `“${visible(target.name)}” ${visible(target.role)}`,
    where: target === null ? "" : [...target.within.map(visible), new URL(target.frame).host].join(" · "),
  };
}

/** A saved step, as it is in the file: parameters by their name. */
export function shownStep(step: LibraryStep): ShownStep {
  return { ...describe(step), values: valuesOf(step).map(({ field, parts }) => ({ field, parts })) };
}

/** What the save screen shows. Throws as {@link entryOf} does, so that a bad choice is told at once. */
export function draftOf(trace: Trace, choices: SaveChoices, accounts: readonly string[]): Draft {
  const { recorded, steps, params } = build(trace, choices);
  const kept = recorded.flatMap((_step, index) => (choices.drop.includes(index) ? [] : [index]));
  const asking = new Set(opensThatAsk(steps, params, accounts).map((at) => kept[at]));
  return {
    params: params.map(({ name, default: value }) => (value === undefined ? { name } : { name, default: visible(value) })),
    needsUser: trace.needsUser,
    steps: recorded.map((original, index) => {
      const at = kept.indexOf(index);
      const step = steps[at] ?? original;
      const columns = cellsFor(trace, index);
      const before = trace.steps[index];
      return {
        ...describe(step),
        values: valuesOf(step),
        row: columns.length === 0 ? null : {
          recorded: visible((before === undefined ? null : targetOf(before)?.column) ?? "") || null,
          chosen: choices.rows.find((row) => row.step === index)?.column ?? null,
          columns: columns.map(({ column, text }) => ({ column, label: visible(column), text: visible(text) })),
        },
        dropped: at === -1,
        asks: asking.has(index),
      };
    }),
  };
}

/** A template as the model reads it: a value that is already a parameter is only `{name}`. */
function readable(template: string): string {
  return templateParts(template)
    .map(({ text, isParam }) => (isParam ? `{${text}}` : text))
    .join("");
}

function elementOf({ role, name, within, frame, row }: Target): object {
  return { role, name, within, frame, ...(row === undefined ? {} : { hasRow: true }) };
}

/** A step without the text of its row, which is what the page says and not what was done. */
function forModel(step: LibraryStep): object {
  const target = targetOf(step);
  return {
    ...step,
    ...(target === null ? {} : { target: elementOf(target) }),
    ...(step.do === "open" ? { url: readable(step.url) } : {}),
    ...(step.do === "type" || step.do === "expect" ? { text: readable(step.text) } : {}),
    ...(step.do === "select" ? { value: readable(step.value) } : {}),
  };
}

/** The steps left by the user, as JSON for the model, with their numbers in the recording. */
export function stepsForModel(trace: Trace, choices: SaveChoices): string {
  const { steps } = build(trace, choices);
  const kept = trace.steps.flatMap((_step, index) => (choices.drop.includes(index) ? [] : [index]));
  const text = JSON.stringify(steps.map((step, at) => ({ step: kept[at], ...forModel(step) })));
  if (text.length > MAX_MODEL_CHARS) {
    throw new LibraryError(TOO_LONG);
  }
  return text;
}

/**
 * The choices of the user, with what the model adds to them. The user's come first: what does not go
 * with them is left out. Throws when the proposal does not fit the recorded steps, or goes further
 * than a model may.
 */
export function mergeCleanup(trace: Trace, choices: SaveChoices, proposal: Pick<Cleanup, "drop" | "params">): SaveChoices {
  if (proposal.params.some(({ field }) => field === "row") || proposal.drop.some((index) => trace.steps[index]?.do === "expect")) {
    throw new LibraryError(NOT_FOR_MODEL);
  }
  applyCleanup(trace.steps, proposal);
  const named = new Set(choices.params.map(({ step }) => step));
  const drop = [...new Set([...choices.drop, ...proposal.drop.filter((index) => !named.has(index))])];
  let merged: SaveChoices = { ...choices, drop };
  build(trace, merged);
  for (const param of proposal.params) {
    const next = { ...merged, params: [...merged.params, param] };
    try {
      build(trace, next);
      merged = next;
    } catch (error) {
      if (!(error instanceof LibraryError)) {
        throw error;
      }
      // The user removed that step, or named that value otherwise.
    }
  }
  return merged;
}
