/** Small text helpers. Pure. */

/** `text` cut to at most `max` characters (code points, never half a surrogate pair). */
export function clipText(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return Array.from(text).slice(0, max).join("");
}
