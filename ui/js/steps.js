// A step of a saved action or test in words. The main process gives the parts; names, texts and
// addresses in them come from pages and files: set as text only.

import { node } from "./bridge.js";

export function valueText({ parts }) {
  const text = node("span", "value");
  for (const part of parts) text.append(part.isParam ? node("span", "param", `{${part.text}}`) : part.text);
  return text;
}

/** A value of a request, or where it is taken from: a secret is never in the file. */
export function fieldText(value) {
  const line = node("p", "muted", `${value.label}: `);
  line.append(value.source ?? valueText(value));
  return line;
}

export function stepText(step) {
  const line = node("p", "", step.label);
  if (step.address) {
    line.append(" ", valueText({ parts: step.address }));
    return line;
  }
  const own = step.values.find(({ field }) => field !== "row");
  if (own) line.append(...(own.field === "url" ? [" ", valueText(own)] : [" “", valueText(own), "”"]));
  if (step.element) line.append(own ? " in " : /^Press|^Read/.test(step.label) ? ": " : " ", step.element);
  return line;
}

/** The row that tells the element, or `null`. */
export function rowText(step) {
  const row = step.values.find(({ field }) => field === "row");
  if (!row) return null;
  const line = node("p", "muted", "Row: ");
  line.append(valueText(row));
  return line;
}

/** One step of a list that nothing can be changed in. */
export function stepItem(step) {
  const item = node("li", "step");
  item.append(stepText(step));
  if (step.address) {
    // The address shows its own already.
    for (const value of step.values) if (!/^\/(?:path|query)\//.test(value.field)) item.append(fieldText(value));
  }
  if (step.where) item.append(node("p", "muted", step.where));
  const row = rowText(step);
  if (row) item.append(row);
  return item;
}

/** The texts read, each under its name. */
export function readBlocks(reads) {
  return reads.map(({ name, text }) => {
    const block = node("details", "read");
    block.open = true;
    const body = node("div", "read-text", text.trim() === "" ? "(nothing)" : text);
    body.tabIndex = 0;
    body.setAttribute("role", "group");
    body.setAttribute("aria-label", `Text read as ${name}`);
    block.append(node("summary", "", name), body);
    return block;
  });
}
