/** Sends the browser's own user agent, not Chrome's, to the hosts that ask for it (see `shared/user-agent`). */

import type { WebRequest } from "electron";
import { wantsOpenAgent } from "../shared/user-agent";

/** Chromium allows one such listener per session. What the page reads is the preload's part. */
export function sendOpenAgent(session: { readonly webRequest: Pick<WebRequest, "onBeforeSendHeaders"> }, userAgent: string): void {
  session.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, respond) => {
    respond(wantsOpenAgent(url) ? { requestHeaders: { ...requestHeaders, "User-Agent": userAgent } } : {});
  });
}
