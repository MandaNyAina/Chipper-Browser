/**
 * Popup policy: what to do with a window the page asks to open, and with a tab that navigated.
 *
 * Ported from `chipper-core::popups`. Pure: no Electron.
 */

import { isBlockedUrl } from "./blocklist";

/** Outcome of a request to open a new window. */
export type OpenDecision = "deny" | "open-tab";

/**
 * Decides whether a popup/new-window request for `url` may open a tab, given the active
 * blocklist `patterns`. Only http(s) URLs can open. Every other scheme (`file:`, `data:`,
 * `javascript:`, `chrome:`...) and anything that is not an absolute URL is denied, and so is a
 * blank target (the empty string and `about:blank`): `window.open` returns `null`, so the page
 * can never fill such a tab (ad scripts open `window.open('')` and then set `.location` on
 * the result), and it would stay blank forever.
 */
export function decideOpen(url: string, patterns: readonly string[]): OpenDecision {
  return isWebUrl(url) && !isBlockedUrl(url, patterns) ? "open-tab" : "deny";
}

/**
 * True when a tab currently showing `currentUrl` must be closed (it landed on a blocked URL,
 * e.g. through a redirect). An empty URL is never closed.
 */
export function shouldCloseTab(currentUrl: string, patterns: readonly string[]): boolean {
  return isBlockedUrl(currentUrl, patterns);
}

/** What is known about a tab whose main-frame navigation the blocklist cancelled. */
export interface BlockedNavigationFacts {
  /** The tab's main frame finished loading at least once. */
  readonly loaded: boolean;
  /**
   * The tab was opened by a page (popup, `target=_blank`, middle click) and the user has not
   * navigated it themselves yet (address bar, back / forward / reload).
   */
  readonly untouchedPopup: boolean;
}

/**
 * Whether a main-frame navigation cancelled by the blocklist closes its tab.
 *
 * A tab that never loaded is closed (its very first navigation went to a listed host). An
 * untouched popup is closed even if it loaded: a pop-under can hop through an intermediate
 * page (a link shortener) and redirect from there. Once the user drives the tab, a blocked
 * navigation only shows a notice and keeps the page.
 */
export function closeOnBlockedNavigation(facts: BlockedNavigationFacts): boolean {
  return !facts.loaded || facts.untouchedPopup;
}

/** What is known about a tab that was just closed. */
export interface ClosedTabFacts {
  readonly closedWasActive: boolean;
  /** The tab that opened the closed one, if any. */
  readonly opener: number | null;
  readonly openerExists: boolean;
}

/**
 * The tab to activate right after closing a tab (ids as in the tab list), or `null` to keep
 * the list's default neighbour. Only the foreground tab hands the focus over, and only to the
 * tab that opened it while that tab still exists: closing a background tab never changes the
 * active tab.
 */
export function tabToActivateAfterClose(facts: ClosedTabFacts): number | null {
  return facts.closedWasActive && facts.openerExists ? facts.opener : null;
}

function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
