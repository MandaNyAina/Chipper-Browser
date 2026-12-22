/**
 * Reads the total shown on a page, to compare it with the maximum of a remembered purchase.
 *
 * Fail closed: a wrong low amount would let a purchase through, so every line that speaks of a
 * total must be understood completely. One word, digit or sign too many gives `null`, and the
 * user is asked. Pure.
 */

import type { Amount } from "./agent-types";
import { plainWords } from "./text";

const SYMBOLS: Readonly<Record<string, string>> = { "€": "EUR", "£": "GBP", $: "USD", US$: "USD", CA$: "CAD", A$: "AUD" };
const CURRENCY = String.raw`US\$|CA\$|A\$|[$€£]|\b(?:EUR|USD|GBP|CAD|AUD|NZD|CHF|MGA)\b`;
const NUMBER = String.raw`(?<![\d.,])(?:\d{1,3}(?:[ .,']\d{3})+|\d+)(?:[.,]\d{1,2})?(?![.,]?\d)`;
const MONEY = new RegExp(`(${CURRENCY})? ?(${NUMBER}) ?(${CURRENCY})?`, "gu");

const SUBTOTAL = /\b(?:sub|sous)[ -]?total\b/giu;
const ITEM_COUNT = /\b\d+ (?:items?|articles?|products?|produits?)\b/giu;
/** The only words a total's line may hold. "savings", "month" or "today" change its meaning. */
const TOTAL_WORDS: ReadonlySet<string> = new Set(
  (
    "total grand order cart amount balance price to pay due payable the your of incl including included inclusive tax taxes vat " +
    "montant prix a payer commande panier de la le du votre ttc tva inclus incluse incluses compris comprise comprises"
  ).split(" "),
);

/** Other names of the total: they must show the same amount. */
const COMPETING =
  /(?:^| )(?:(?:amount|balance|payment|now) due|amount payable|due today|to pay|you pay|a payer|(?:montant|solde) du)(?: |$)/u;
/** A sum in any currency: a sign, cents, or a number next to a three-letter code. */
const ANY_MONEY = /\p{Sc}|\d[.,]\d{2}(?!\d)|\d ?[A-Z]{3}\b|\b[A-Z]{3} ?\d/u;

/** Whether the line under an amount may change it: a crossed-out price, cents, a supplement. */
function changesAmount(after: string, below: boolean): boolean {
  return /^[\p{N}\p{S}\p{Pd}]/u.test(after) || ANY_MONEY.test(after) || (below && /\p{N}/u.test(after));
}

function currencyOf(before: string | undefined, after: string | undefined): string | null {
  const [first, second] = [before, after].map((mark) => (mark === undefined ? null : (SYMBOLS[mark] ?? mark)));
  if (first === null || second === null || first === second) {
    return first ?? second ?? null;
  }
  // "$50 CAD": the code says which dollar the bare sign means.
  return before === "$" && /^(?:CAD|AUD|NZD)$/u.test(second ?? "") ? (second ?? null) : null;
}

/** `1,249.00`, `1 249,00`, `1.249`... Three digits after the last separator are thousands. */
function valueOf(text: string): number | null {
  const [, whole = "", decimals = ""] = /^(.*?)(?:[.,](\d{1,2}))?$/u.exec(text) ?? [];
  const separators = new Set(whole.replace(/\d/gu, ""));
  const decimalMark = decimals === "" ? "" : text.charAt(whole.length);
  if (separators.size > 1 || separators.has(decimalMark)) {
    return null;
  }
  const value = Number(`${whole.replace(/\D/gu, "")}.${decimals || "0"}`);
  return Number.isSafeInteger(Math.round(value * 100)) ? value : null;
}

/** The amounts of `line`, and what is left of it without them. */
function takeMoney(line: string): { amounts: Amount[]; rest: string } {
  const amounts: Amount[] = [];
  const rest = line.replace(MONEY, (match: string, before?: string, number?: string, after?: string) => {
    const currency = currencyOf(before, after);
    const value = valueOf(number ?? "");
    if (currency === null || value === null) {
      return match;
    }
    amounts.push({ value, currency });
    return " ";
  });
  return { amounts, rest };
}

/** Whether a total's line, without its amounts, says nothing but "this is the total". */
function isPlainTotal(rest: string): boolean {
  const text = rest.replace(ITEM_COUNT, " ");
  return /^[\p{L}\p{M} :()*.,']*$/u.test(text) && plainWords(text).every((word) => TOTAL_WORDS.has(word));
}

/** The page's total, or `null` unless exactly one amount is shown as the total. */
export function extractTotal(pageText: string): Amount | null {
  const lines = pageText
    .split(/[\r\n]+/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "");
  let found: Amount | null = null;
  let named = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(SUBTOTAL, " ");
    const words = plainWords(line);
    const saysTotal = words.includes("total");
    const competes = COMPETING.test(words.join(" "));
    if (!saysTotal && !competes) {
      continue;
    }
    let { amounts, rest } = takeMoney(line);
    let after = lines[index + 1] ?? "";
    const below = amounts.length === 0;
    if (below) {
      // A page often puts the amount on the line below its label.
      ({ amounts, rest } = takeMoney(`${line} ${after}`));
      after = lines[index + 2] ?? "";
    }
    if (amounts.length === 0 && !competes && !/\p{N}/u.test(rest)) {
      continue; // A heading or a sentence: it shows no amount at all.
    }
    if (amounts.length === 0 || changesAmount(after, below) || !isPlainTotal(rest)) {
      return null;
    }
    for (const amount of amounts) {
      if (found !== null && (found.value !== amount.value || found.currency !== amount.currency)) {
        return null;
      }
      found = amount;
    }
    named ||= saysTotal;
  }
  return named ? found : null;
}
