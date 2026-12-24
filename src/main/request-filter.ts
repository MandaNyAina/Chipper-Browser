/**
 * Decides, for every network request of every page, whether it is blocked: first the user's
 * blocklist, then the ad engine. Anything that is not a web request (`chipper:`, `data:`,
 * `blob:`...) is never blocked here.
 *
 * Ported from `chipper-core::decision` and `chipper-app::handlers::request`. A request that
 * does not parse is cancelled (fail closed). Every document load, each redirect hop included,
 * also has to pass the fence of the agent's tabs (`shared/navigation-fence`).
 */

import type { OnBeforeRequestListenerDetails, WebRequest } from "electron";
import type { NavigationAttempt } from "../shared/navigation-fence";
import type { AdEngine } from "./ad-engine";
import type { BlocklistStore } from "./stores/blocklist-store";

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:"]);

/** Called when a main-frame navigation was cancelled by the filter. */
export type BlockedNavigationListener = (webContentsId: number, url: string) => void;

/** Whether a document load of this web contents may leave. */
export type NavigationFilter = (webContentsId: number, attempt: NavigationAttempt) => boolean;

/** Installs the request filter on a session. */
export class RequestFilter {
  /** By request id, the address that redirected it: the next look at the request is that hop. */
  private readonly redirects = new Map<number, string>();

  constructor(
    private readonly blocklist: Pick<BlocklistStore, "isBlocked">,
    private readonly ads: Pick<AdEngine, "shouldBlock">,
    private readonly onBlockedNavigation: BlockedNavigationListener,
    private readonly fence: NavigationFilter = () => true,
  ) {}

  /** Starts filtering `session`. Chromium allows one such listener per session. */
  attach(session: { readonly webRequest: Pick<WebRequest, "onBeforeRequest" | "onBeforeRedirect" | "onCompleted" | "onErrorOccurred"> }): void {
    session.webRequest.onBeforeRedirect(({ id, url }) => {
      this.redirects.set(id, url);
    });
    const ended = ({ id }: { readonly id: number }): void => {
      this.redirects.delete(id);
    };
    session.webRequest.onCompleted(ended);
    session.webRequest.onErrorOccurred(ended);
    session.webRequest.onBeforeRequest((details, respond) => {
      let cancel: boolean;
      let isHeld = false;
      try {
        cancel = this.shouldCancel(details);
        isHeld = !cancel && !this.passes(details);
      } catch {
        // Fail closed: a listener that throws never answers, which would leave the request
        // hanging; refusing it is the safe answer.
        cancel = true;
      }
      if (cancel && details.resourceType === "mainFrame" && details.webContents !== undefined) {
        this.onBlockedNavigation(details.webContents.id, details.url);
      }
      respond({ cancel: cancel || isHeld });
    });
  }

  private passes({ id, url, method, resourceType, webContents }: OnBeforeRequestListenerDetails): boolean {
    if ((resourceType !== "mainFrame" && resourceType !== "subFrame") || webContents === undefined) {
      return true;
    }
    return this.fence(webContents.id, { url, method, isMainFrame: resourceType === "mainFrame", redirectedFrom: this.redirects.get(id) ?? null });
  }

  /** Whether the request must be cancelled. */
  shouldCancel(details: OnBeforeRequestListenerDetails): boolean {
    let url: URL;
    try {
      url = new URL(details.url);
    } catch {
      // Fail closed: a URL we cannot read is a URL the blocklist cannot judge, and a hostile
      // page could pick a spelling the two parsers disagree on.
      return true;
    }
    if (!WEB_PROTOCOLS.has(url.protocol)) {
      return false;
    }
    return this.blocklist.isBlocked(url) || this.ads.shouldBlock(details);
  }
}
