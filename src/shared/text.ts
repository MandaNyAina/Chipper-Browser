/** Small text helpers. Pure. */

/** `text` cut to at most `max` characters (code points, never half a surrogate pair). */
export function clipText(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return Array.from(text).slice(0, max).join("");
}

/**
 * The words and numbers of `text`, lowercased, without accents and invisible characters, so
 * `D<zero-width space>elete`, `ＤＥＬＥＴＥ` and `Delete` are one word.
 */
export function plainWords(text: string): string[] {
  const plain = text.normalize("NFKD").replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
  return plain.toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];
}
