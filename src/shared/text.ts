/** Small text helpers. Pure. */

/** `text` cut to at most `max` characters (code points, never half a surrogate pair). */
export function clipText(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return Array.from(text).slice(0, max).join("");
}

/** `text` percent-decoded. One broken escape must not hide the others. */
export function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/%([0-7][0-9a-f])/giu, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/**
 * The words and numbers of `text`, lowercased, without accents and invisible characters, so
 * `D<zero-width space>elete`, `ＤＥＬＥＴＥ` and `Delete` are one word.
 */
export function plainWords(text: string): string[] {
  const plain = text.normalize("NFKD").replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
  return plain.toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];
}
