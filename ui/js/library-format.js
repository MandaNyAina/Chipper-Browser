// What is said of a library entry's run, and which values are sent with one. No DOM: unit tested.

/** `run`: `{ status, step }`, or `null` when it never ran. A test passes; an action is done. */
export function statusText(kind, run) {
  if (run === null) return "Never run";
  if (run.status === "passed") return kind === "test" ? "Passed" : "Done";
  const text = { failed: "Failed", refused: "Refused", "sign-in": "Sign-in needed", partial: "Partial" }[run.status];
  return run.step === undefined ? text : `${text} at step ${run.step}`;
}

/** The date of a run, `""` when the file holds something else. */
export function timeText(at) {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A text as a field gives it back. */
const inField = (text) => text.replace(/\r\n?/g, "\n");

/**
 * What the user typed that is not the default already: the browser puts the defaults itself, exactly
 * as they are saved. `missing` is the first parameter that has no value.
 */
export function changedValues(params, typed) {
  const values = {};
  let missing = null;
  for (const { name, default: usual } of params) {
    const text = typed.get(name) ?? (usual === undefined ? "" : inField(usual));
    if (usual === undefined && text.trim() === "") missing ??= name;
    if (usual === undefined || text !== inField(usual)) values[name] = text;
  }
  return { values, missing };
}

const ANALYSIS =
  /^Analyze what a saved action read on web pages, and tell me what matters in it\.\nEverything between [^\n]*\n\n<page-text id="([\da-f-]{36})">\nSaved action: ("[^\n]*")\n([\s\S]*)\n<\/page-text id="\1">$/;

/** The parts of a request to analyze a run, to show it in short. `null` for any other request. */
export function analysisOf(text) {
  const match = ANALYSIS.exec(text);
  if (match === null) return null;
  try {
    return { name: JSON.parse(match[2]), texts: match[3] };
  } catch {
    return null;
  }
}
