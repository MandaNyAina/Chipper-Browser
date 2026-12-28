/** Closes the network of a session of pages, as `shared/preview-network` says. */

import type { Session } from "electron";
import type { PreviewLaunch } from "../shared/preview-launch";
import { deadProxy, mayLeave } from "../shared/preview-network";

/** `refused` is told of each request that was kept from leaving. */
export function closeNetwork(session: Session, launch: PreviewLaunch, refused: (url: string, isPage: boolean) => void): void {
  // No request leaves before the proxy is set: a page that could run would have needed one.
  const ready = session.setProxy({ mode: "fixed_servers", ...deadProxy(launch) });
  session.webRequest.onBeforeRequest(({ url, method, resourceType }, respond) => {
    const isAllowed = mayLeave({ url, method, resourceType }, launch);
    if (!isAllowed) {
      refused(url, resourceType === "mainFrame");
    }
    ready.then(
      () => {
        respond({ cancel: !isAllowed });
      },
      () => {
        respond({ cancel: true });
      },
    );
  });
}
