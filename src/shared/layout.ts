/** Where the toolbar, the page of a tab and the agent panel go in the window. Pure. */

export interface Rectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const PANEL_WIDTH = 380;
/** The panel gives up width before the page of the tab gets narrower than this... */
const MIN_TAB_WIDTH = 480;
/** ...but no further than this: in a smaller window the page gives way, or nothing could be read. */
const MIN_PANEL_WIDTH = 280;

export function computeLayout(
  width: number,
  height: number,
  toolbarHeight: number,
  panelOpen: boolean,
): { toolbar: Rectangle; tab: Rectangle; panel: Rectangle | null } {
  const below = Math.max(0, height - toolbarHeight);
  const wanted = Math.max(MIN_PANEL_WIDTH, Math.min(PANEL_WIDTH, width - MIN_TAB_WIDTH));
  const panelWidth = panelOpen ? Math.min(wanted, width) : 0;
  return {
    toolbar: { x: 0, y: 0, width, height: toolbarHeight },
    tab: { x: 0, y: toolbarHeight, width: width - panelWidth, height: below },
    panel: panelOpen ? { x: width - panelWidth, y: toolbarHeight, width: panelWidth, height: below } : null,
  };
}
