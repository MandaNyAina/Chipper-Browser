// What a request holds, on its approval card. The user agrees to all of it, so nothing is cut or folded.
// Names and values come from a model that read pages: set as text only.

import { node } from "./bridge.js";

/** The method and the address are in the action of the card already. A value is quoted by the main process, a reference is not. */
export function requestParts({ operation, fields }) {
  const parts = [];
  if (operation !== null) parts.push(node("p", "quoted", "Runs " + operation));
  if (fields.length > 0) {
    const list = node("dl", "request");
    for (const { label, value, isRef } of fields) list.append(node("dt", "quoted", label), node("dd", isRef ? "quoted ref" : "quoted", value));
    parts.push(list);
  }
  return parts;
}
