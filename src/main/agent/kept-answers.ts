/** Values of answers that a later request may send back to the site that gave them. In memory only. */

import { extract, type Json } from "../../shared/request";
import type { Answer, Answers } from "./page-network";

/** Values kept, and the length of one. */
const MAX_ANSWERS = 100;
const MAX_ANSWER_CHARS = 8192;

export class KeptAnswers {
  private readonly values = new Map<string, { readonly value: string; readonly origin: string }>();

  get all(): Answers {
    return this.values;
  }

  /** `url`: where the answer came from. Whether it was kept. */
  keep(name: string, value: string, url: string): boolean {
    this.values.delete(name); // An older one must not stand for it.
    if (value === "" || value.length > MAX_ANSWER_CHARS) {
      return false;
    }
    this.values.set(name, { value, origin: new URL(url).origin });
    const [oldest] = this.values.keys();
    if (this.values.size > MAX_ANSWERS && oldest !== undefined) {
      this.values.delete(oldest);
    }
    return true;
  }

  forget(names: readonly string[]): void {
    names.forEach((name) => this.values.delete(name));
  }
}

/** `undefined`: the text is not JSON. */
export function jsonOf(text: string): Json | undefined {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
}

/** The value at each path, and its text. `undefined`: there is none. */
export function valuesAt(json: Json | undefined, wanted: readonly { readonly path: string; readonly as: string }[]): { readonly as: string; readonly path: string; readonly value: Json | undefined; readonly text: string }[] {
  return wanted.map(({ path, as }) => {
    const value = json === undefined ? undefined : extract(json, path);
    return { as, path, value, text: value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value) };
  });
}

/** Whether a value can be sent again: one that is alone, of an answer that is whole. */
export function canKeep(value: Json | undefined, { end, isCut }: Answer): boolean {
  return (end === "closed" || end === "marker") && !isCut && value !== undefined && value !== null && typeof value !== "object";
}
