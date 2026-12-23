/**
 * Where a page may send a view by itself (a link, a script, a redirect). Navigations the user
 * starts from the address bar go through `loadURL` and never reach these checks.
 *
 * Pure: no Electron. The rule is an allowlist, so a scheme nobody thought of (an external
 * protocol handler such as `zoommtg:`, `file:`, `view-source:`, `javascript:`, `devtools:`)
 * is refused instead of reaching the operating system or one of our privileged pages.
 */

/** Our own pages a tab may show. The toolbar page (`ui`) and the suggest overlay are not here. */
const TAB_PAGE_HOSTS: ReadonlySet<string> = new Set(["home", "history", "blocklist", "settings", "library"]);

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Whether a page may send its own top-level frame to `target`. `current` is the URL the frame
 * shows now. Web pages go to web pages only: a website must not be able to open `chipper://`
 * pages (they hold the bridge) or `about:`/`data:`/`blob:` documents. One of our own pages may
 * go to another one of ours.
 */
export function allowMainFrameNavigation(target: string, current: string): boolean {
  const url = parse(target);
  if (url === null) {
    return false;
  }
  if (url.protocol === "http:" || url.protocol === "https:") {
    return true;
  }
  if (url.protocol === "chipper:") {
    const from = parse(current);
    return from?.protocol === "chipper:" && TAB_PAGE_HOSTS.has(url.hostname);
  }
  return false;
}

/**
 * Whether a subframe may navigate to `target`. Players and ad frames use `about:`, `data:` and
 * `blob:` documents, so those stay; our own scheme and every other one (external protocol
 * handlers, `file:`) do not.
 */
export function allowSubframeNavigation(target: string): boolean {
  const url = parse(target);
  return url !== null && ["http:", "https:", "about:", "data:", "blob:"].includes(url.protocol);
}
