// What a request holds, on its approval card. The user agrees to all of it, so nothing is cut or folded.
// Names and values come from a model that read pages: set as text only.

import { node } from "./bridge.js";

/** A box to let a field change in an "Always". Never ticked by itself. */
function tickFor({ label, isInAddress }) {
  const row = node("label", "tick");
  const box = node("input");
  box.type = "checkbox";
  box.checked = false;
  row.append(box, node("span", "", isInAddress ? "May change, in the address" : "May change"));
  box.ariaLabel = `May change: ${label}`;
  return { row, box };
}

/**
 * The method and the address are in the action of the card already. A value is quoted by the main process, a reference is not.
 * `ticks` gets the box of each field that may change. `null`: "Always" is not offered.
 */
export function requestParts({ operation, fields }, ticks = null) {
  const parts = [];
  if (operation !== null) parts.push(node("p", "quoted", "Runs " + operation));
  // Those of the address are only listed for their box.
  const shown = fields.filter((field) => ticks !== null || !field.isInAddress);
  if (shown.length > 0) {
    const list = node("dl", "request");
    for (const field of shown) {
      const { at, label, value, isRef } = field;
      const cell = node("dd", isRef ? "quoted ref" : "quoted", value);
      list.append(node("dt", "quoted", label), cell);
      if (ticks !== null && field.canVary) {
        const { row, box } = tickFor(field);
        ticks.push({ at, box });
        const choice = node("dd", "choice");
        choice.append(row);
        list.append(choice);
      }
    }
    parts.push(list);
  }
  return parts;
}
