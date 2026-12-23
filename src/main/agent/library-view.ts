/**
 * What the library page and the panel show of the library. Files may come from another machine and
 * results hold texts of web pages: what is shown has its invisible characters marked.
 */

import { type Entry, LibraryError, type RunResult } from "../../shared/library";
import { isLibraryId, type LibraryStore } from "../stores/library-store";
import { visible } from "./look";
import { type ShownStep, shownStep } from "./saving";

export interface EntryView {
  readonly name: string;
  readonly kind: Entry["kind"];
  readonly steps: readonly ShownStep[];
}

type RunView = Pick<RunResult, "status" | "step" | "reason" | "at">;

export interface ResultView extends RunView {
  readonly reads: readonly { readonly name: string; readonly text: string }[];
}

type Store = Pick<LibraryStore, "list" | "get" | "lastRun">;

export function entryViewOf({ name, kind, steps }: Entry): EntryView {
  return { name: visible(name), kind, steps: steps.map(shownStep) };
}

function runViewOf({ status, step, reason, at }: RunResult): RunView {
  return { status, ...(step === undefined ? {} : { step }), ...(reason === undefined ? {} : { reason: visible(reason) }), at };
}

export function resultViewOf(result: RunResult): ResultView {
  return { ...runViewOf(result), reads: Object.entries(result.reads).map(([name, text]) => ({ name: visible(name), text: visible(text) })) };
}

/** The whole list, without the texts read. */
export async function libraryList(store: Store): Promise<unknown> {
  const items = await store.list();
  const entries = items.flatMap((item) =>
    "error" in item
      ? []
      : [{
          id: item.id,
          name: visible(item.entry.name),
          kind: item.entry.kind,
          params: item.entry.params.length,
          lastRun: item.lastRun === null ? null : runViewOf(item.lastRun),
          runError: item.runError ?? null,
        }],
  );
  return {
    entries: entries.sort((a, b) => a.name.localeCompare(b.name)),
    // The store only touches files named by an id: another one may be the user's own.
    broken: items.flatMap((item) => ("error" in item ? [{ id: item.id, file: `${visible(item.id)}.json`, error: item.error, canDelete: isLibraryId(item.id) }] : [])),
  };
}

/** One entry, with its steps and its last result. */
export async function libraryEntry(store: Store, id: string): Promise<unknown> {
  const entry = await store.get(id);
  if (entry === null) {
    throw new LibraryError("This entry no longer exists.");
  }
  let lastRun: RunResult | null = null;
  let runError: string | null = null;
  try {
    lastRun = await store.lastRun(id);
  } catch (error) {
    if (!(error instanceof LibraryError)) {
      throw error;
    }
    runError = error.message;
  }
  return {
    id,
    ...entryViewOf(entry),
    description: visible(entry.description),
    // As they are: the user edits them.
    params: entry.params,
    needsUser: entry.needsUser,
    lastRun: lastRun === null ? null : resultViewOf(lastRun),
    runError,
  };
}
