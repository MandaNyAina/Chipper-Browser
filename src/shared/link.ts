/**
 * What the user is asked before a link of the agent panel opens. The address was written by a
 * model that read pages: opening it sends all of it away, around the rules on data leaving an
 * account. Pure.
 */

/** Longest address offered: a longer one could not be read in the question. */
export const MAX_LINK_CHARS = 2048;

export interface LinkQuestion {
  /** What to open: exactly what the question shows. */
  readonly address: string;
  readonly message: string;
  readonly detail: string;
}

/** `null` for an address that is never opened. */
export function linkQuestion(url: string): LinkQuestion | null {
  if (!URL.canParse(url)) {
    return null;
  }
  const { protocol, username, password, hostname, href } = new URL(url);
  if ((protocol !== "http:" && protocol !== "https:") || username !== "" || password !== "" || href.length > MAX_LINK_CHARS) {
    return null;
  }
  return {
    address: href,
    message: `Open a page on ${hostname}?`,
    detail: `The agent wrote this address. Opening it sends everything in it to this site.\n\n${href}`,
  };
}
