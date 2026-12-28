/**
 * Passkeys on a phone: what the page asks, what the helper program (`passkey-helper/`) answers, and when
 * a page may ask. Electron has no window for this and macOS keeps its own for the apps Apple allows.
 */

/** Longest request of a page, in characters: Google's take 11,000. The helper has limits of its own for each part, and reads 64 KiB. */
export const MAX_PASSKEY_REQUEST = 48 * 1024;
/** More than any answer takes, for everything the helper says. */
export const MAX_HELPER_OUTPUT = 256 * 1024;
/** The largest QR code there is, in squares. */
const MAX_QR_SIZE = 177;

/** The error names a page may be given. */
const ERRORS = ["NotAllowedError", "TypeError", "SecurityError", "NotSupportedError", "InvalidStateError"] as const;
export type PasskeyError = (typeof ERRORS)[number];

/** What the page is told. `unavailable`: as if Chipper offered nothing, Chromium's own answer stands. */
export type PasskeyReply = { readonly ok: Record<string, unknown> } | { readonly error: PasskeyError } | { readonly unavailable: true };

/** What the window shows. */
export type PasskeyView =
  | { readonly step: "scan"; readonly site: string; readonly size: number; readonly modules: string }
  | { readonly step: "connecting" | "approve" }
  | { readonly step: "failed"; readonly text: string };

export type HelperEvent = { readonly view: PasskeyView } | { readonly reply: PasskeyReply; readonly text: string | null };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads a page's request, or `null`. What is asked is judged by the helper, against the origin we give it. */
export function parsePasskeyRequest(raw: unknown): { readonly id: string; readonly ceremony: Record<string, unknown> } | null {
  if (typeof raw !== "string" || raw.length > MAX_PASSKEY_REQUEST) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(raw);
    return isObject(value) && typeof value.id === "string" && value.id.length <= 64 && isObject(value.ceremony) ? { id: value.id, ceremony: value.ceremony } : null;
  } catch {
    return null;
  }
}

/** The line the helper reads. */
export function helperLine(origin: string, ceremony: Record<string, unknown>): string {
  return `${JSON.stringify({ v: 1, origin, ceremony })}\n`;
}

/** What the user is told, by the helper's reason. `null`: they know, they did it. */
const REASONS: Readonly<Record<string, string | null>> = {
  invalid: "This site sent a request that makes no sense.",
  site: "This site may not use the passkeys it asked for.",
  unsupported: "This site asks for a kind of passkey that does not work here.",
  registered: "Your phone already has a passkey for this account.",
  declined: "The request was declined on the phone.",
  no_passkey: "There is no passkey for this site on that phone.",
  timeout: "It took too long. Try again from the page.",
  cancelled: null,
  bluetooth: "Turn on Bluetooth, and allow Chipper Browser to use it in System Settings › Privacy & Security › Bluetooth.",
  network: "The phone's server cannot be reached. Check the connection.",
};
const LOST = "The connection to the phone was lost. Try again from the page.";

/** What a request ends with when the helper stops without a word. */
export const HELPER_STOPPED: HelperEvent = { reply: { error: "NotAllowedError" }, text: LOST };

/** Reads one line of the helper. Anything unknown ends the request. */
export function parseHelperLine(line: string): HelperEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return HELPER_STOPPED;
  }
  if (!isObject(value)) {
    return HELPER_STOPPED;
  }
  const { event, site, size, modules, response, error, reason } = value;
  switch (event) {
    case "qr":
      return typeof site === "string" && typeof modules === "string" && typeof size === "number" && Number.isInteger(size) && size > 0 && size <= MAX_QR_SIZE
        ? { view: { step: "scan", site, size, modules } }
        : HELPER_STOPPED;
    case "connecting":
    case "approve":
      return { view: { step: event } };
    case "done":
      return isObject(response) ? { reply: { ok: response }, text: null } : HELPER_STOPPED;
    case "failed": {
      const name = ERRORS.find((known) => known === error) ?? "NotAllowedError";
      const text = typeof reason === "string" && Object.hasOwn(REASONS, reason) ? (REASONS[reason] ?? null) : LOST;
      return { reply: { error: name }, text };
    }
    default:
      return HELPER_STOPPED;
  }
}

/** How long what the user did still counts: enough for the redirects between a click and the request. */
const INPUT_COUNTS_MS = 60_000;

/**
 * Whether a page may open the window: it is the one the user looks at, and the user did something in its
 * tab a moment ago, since the last request ended. A page cannot nag, and the agent, whose own input does
 * not count, cannot bring it up.
 */
export function mayAskPasskey(facts: { readonly isActive: boolean; readonly lastInputAt: number; readonly lastEndedAt: number; readonly now: number }): boolean {
  return facts.isActive && facts.lastInputAt > facts.lastEndedAt && facts.now - facts.lastInputAt < INPUT_COUNTS_MS;
}
