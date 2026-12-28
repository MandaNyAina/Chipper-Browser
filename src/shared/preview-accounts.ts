/**
 * The test accounts of a preview: given by name on the first line of the standard input, kept in
 * memory only. The agent fills a field with a name; no value is ever told, written or logged. Pure.
 */

import { isAccountName } from "./library";
import { LaunchError } from "./preview-launch";

export type Accounts = ReadonlyMap<string, string>;

const MAX_ACCOUNTS = 100;
const MAX_VALUE_CHARS = 1000;

/**
 * The accounts of the first line: `{"accounts":{"client.password":"…"}}`. `null` when it is a message
 * of MCP: there are none. Throws a {@link LaunchError} that repeats nothing.
 */
export function parseAccounts(line: string): Accounts | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new LaunchError("standard input: the first line is not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("accounts" in raw)) {
    return null;
  }
  const { accounts } = raw;
  const entries = typeof accounts === "object" && accounts !== null && !Array.isArray(accounts) ? Object.entries(accounts as Record<string, unknown>) : null;
  const isValid = (entry: [string, unknown]): entry is [string, string] =>
    isAccountName(entry[0]) && typeof entry[1] === "string" && entry[1].trim() !== "" && entry[1].length <= MAX_VALUE_CHARS && !/\p{Cc}/u.test(entry[1]);
  if (Object.keys(raw).length !== 1 || entries === null || entries.length > MAX_ACCOUNTS || !entries.every(isValid)) {
    throw new LaunchError("standard input: `accounts` must hold only short texts on one line, by names such as client.password");
  }
  return new Map(entries);
}

/** The ways a value may be written in what is read of a page or of a request. */
function formsOf(value: string): string[] {
  const encoded = encodeURIComponent(value);
  const html = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  return [value, JSON.stringify(value).slice(1, -1), encoded, encoded.replaceAll("%20", "+"), new URLSearchParams([["", value]]).toString().slice(1), html, Buffer.from(value).toString("base64")];
}

/** Puts the name of each account in place of its value, however it is written. */
export function masker(accounts: Accounts): (text: string) => string {
  const forms = [...accounts].flatMap(([name, value]) => [...new Set(formsOf(value))].map((form) => [form, `[account: ${name}]`] as const));
  // The longest first: a value may hold another one.
  forms.sort(([a], [b]) => b.length - a.length);
  if (forms.length === 0) {
    return (text) => text;
  }
  const known = new Map(forms);
  const pattern = new RegExp(forms.map(([form]) => form.replace(/[.*+?^${}()|[\]\\/-]/gu, "\\$&")).join("|"), "gu");
  return (text) => text.replace(pattern, (found) => known.get(found) ?? "[account]");
}
