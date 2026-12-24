/**
 * Which of our pages sent a bridge message, decided from the URL of the frame that sent it
 * (read by the main process), never from anything the page says about itself.
 */

import type { Sender } from "./bridge";

const PAGE_SENDERS: Readonly<Record<string, Sender>> = {
  home: "home-page",
  history: "history-page",
  blocklist: "blocklist-page",
  settings: "settings-page",
  library: "library-page",
};

/** What the main process knows about the frame that sent a message. */
export interface FrameFacts {
  /** The frame belongs to the toolbar view (not to a tab). */
  readonly isToolbar: boolean;
  /** The frame belongs to the agent panel's view, which is not a tab. */
  readonly isPanel: boolean;
  /** The frame belongs to the view of the list under the address bar, which is not a tab either. */
  readonly isSuggest?: boolean;
  /** The frame's URL at the moment of the message. */
  readonly frameUrl: string;
  /** The frame is the top frame of its view: an iframe never speaks for the page. */
  readonly isMainFrame: boolean;
}

/**
 * The sender, or `null` when the frame is not one of ours: a website, a subframe, or one of
 * our pages in the wrong place (the toolbar page loaded in a tab, a tab page in the toolbar).
 */
export function classifySender(facts: FrameFacts): Sender | null {
  if (!facts.isMainFrame) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(facts.frameUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "chipper:") {
    return null;
  }
  if (facts.isToolbar) {
    // Only the toolbar document itself: not another file of `ui/` loaded in the toolbar view.
    return url.hostname === "ui" && (url.pathname === "/" || url.pathname === "/index.html") ? "toolbar" : null;
  }
  if (facts.isPanel) {
    return url.hostname === "agent" && url.pathname === "/" ? "agent-panel" : null;
  }
  if (facts.isSuggest === true) {
    return url.hostname === "suggest" && url.pathname === "/" ? "suggest-page" : null;
  }
  return url.pathname === "/" ? (PAGE_SENDERS[url.hostname] ?? null) : null;
}
