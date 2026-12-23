/**
 * Decides, for every network request of every page, whether it is blocked: first the user's
 * blocklist, then the ad engine. Anything that is not a web request (`chipper:`, `data:`,
 * `blob:`...) is never blocked here.
 *
 * Ported from `chipper-core::decision` and `chipper-app::handlers::request`. A request that
 * does not parse is cancelled (fail closed).
 */

import type { OnBeforeRequestListenerDetails, WebRequest } from "electron";
import type { AdEngine } from "./ad-engine";
import type { BlocklistStore } from "./stores/blocklist-store";

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:"]);

/** Called when a main-frame navigation was cancelled by the filter. */
export type BlockedNavigationListener = (webContentsId: number, url: string) => void;

/** Installs the request filter on a session. */
export class RequestFilter {
  constructor(
    private readonly blocklist: Pick<BlocklistStore, "isBlocked">,
    private readonly ads: Pick<AdEngine, "shouldBlock">,
    private readonly onBlockedNavigation: BlockedNavigationListener,
  ) {}

  /** Starts filtering `session`. Chromium allows one such listener per session. */
  attach(session: { readonly webRequest: Pick<WebRequest, "onBeforeRequest"> }): void {
    session.webRequest.onBeforeRequest((details, respond) => {
      let cancel: boolean;
      try {
        cancel = this.shouldCancel(details);
      } catch {
        // Fail closed: a listener that throws never answers, which would leave the request
        // hanging; refusing it is the safe answer.
        cancel = true;
      }
      if (cancel && details.resourceType === "mainFrame" && details.webContents !== undefined) {
        this.onBlockedNavigation(details.webContents.id, details.url);
      }
      respond({ cancel });
    });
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
