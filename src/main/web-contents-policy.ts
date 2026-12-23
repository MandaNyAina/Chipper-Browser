/**
 * Rules for every web contents the app creates, installed once on `web-contents-created` so no
 * view (toolbar, tab, or one created later) can be missed:
 *
 * - no `<webview>`;
 * - no new window unless the owner of the view allows it (the tab manager replaces the default
 *   handler with the popup policy; everything else keeps the default, which opens nothing);
 * - the toolbar never navigates by itself;
 * - a page's own navigations (link, script, redirect) follow `shared/navigation-policy`.
 */

import { allowMainFrameNavigation, allowSubframeNavigation } from "../shared/navigation-policy";

/** The part of a navigation event we read (Electron's `will-navigate`, `will-redirect`...). */
export interface NavigationDetails {
  readonly url: string;
  readonly isMainFrame: boolean;
  preventDefault(): void;
}

/** The part of `WebContents` this module uses. */
export interface GuardedContents {
  readonly id: number;
  getURL(): string;
  on(event: "will-attach-webview" | "will-navigate" | "will-redirect" | "will-frame-navigate", listener: (event: NavigationDetails) => void): unknown;
  setWindowOpenHandler(handler: () => { action: "deny" }): void;
}

/** Decides one navigation: `true` lets it go ahead. */
export function allowNavigation(isToolbar: boolean, details: Pick<NavigationDetails, "url" | "isMainFrame">, current: string): boolean {
  if (isToolbar) {
    return false;
  }
  return details.isMainFrame ? allowMainFrameNavigation(details.url, current) : allowSubframeNavigation(details.url);
}

/** Applies the rules to one web contents. `isToolbar` is asked at event time. */
export function guardContents(contents: GuardedContents, isToolbar: (id: number) => boolean): void {
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  const guard = (event: NavigationDetails): void => {
    if (!allowNavigation(isToolbar(contents.id), event, contents.getURL())) {
      event.preventDefault();
    }
  };
  for (const name of ["will-navigate", "will-redirect", "will-frame-navigate"] as const) {
    contents.on(name, guard);
  }
}
