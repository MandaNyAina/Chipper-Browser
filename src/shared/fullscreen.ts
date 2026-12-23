/**
 * HTML fullscreen (a video player asking for the whole screen) versus the user's own OS
 * fullscreen: the decisions, as a pure reducer. The Electron layer only executes the effects.
 *
 * Ported from the idea of `chipper-app::fullscreen_plan`. Rules:
 * - the window enters OS fullscreen for an HTML fullscreen only if it was not there already, and
 *   leaves it afterwards only in that case: leaving the video never leaves the user's own
 *   fullscreen;
 * - one tab owns the HTML fullscreen. It ends when that tab closes, when another tab is
 *   activated (the owner's view is hidden: it could never be left otherwise), or when a second
 *   tab asks for it (the first is asked to exit).
 */

/** What is known between two events. */
export interface FullscreenState {
  /** The tab that holds the HTML fullscreen, if any. */
  readonly htmlTab: number | null;
  /** The window was in OS fullscreen when the HTML fullscreen began. */
  readonly osBefore: boolean;
}

/** The state at start-up: no HTML fullscreen. */
export const INITIAL_FULLSCREEN: FullscreenState = { htmlTab: null, osBefore: false };

/** What happened. */
export type FullscreenEvent =
  | { readonly kind: "html-enter"; readonly tab: number; readonly osNow: boolean }
  | { readonly kind: "html-leave"; readonly tab: number }
  | { readonly kind: "tab-activated"; readonly tab: number }
  | { readonly kind: "tab-closed"; readonly tab: number };

/** What the caller must do, in this order. `null` means "leave it as it is". */
export interface FullscreenEffects {
  /** Ask this tab's page to leave its HTML fullscreen. */
  readonly exitHtmlOf: number | null;
  /** Put the window in (`true`) or out of (`false`) OS fullscreen. */
  readonly setOs: boolean | null;
  /** Hide (`true`) or show (`false`) the toolbar. */
  readonly chromeHidden: boolean | null;
}

const NONE: FullscreenEffects = { exitHtmlOf: null, setOs: null, chromeHidden: null };

/** The next state and the effects for one event. */
export function reduceFullscreen(
  state: FullscreenState,
  event: FullscreenEvent,
): { readonly state: FullscreenState; readonly effects: FullscreenEffects } {
  switch (event.kind) {
    case "html-enter":
      return enter(state, event.tab, event.osNow);
    case "html-leave":
    case "tab-closed":
      return state.htmlTab === event.tab ? leave(state, null) : { state, effects: NONE };
    case "tab-activated":
      return state.htmlTab !== null && state.htmlTab !== event.tab ? leave(state, state.htmlTab) : { state, effects: NONE };
  }
}

function enter(state: FullscreenState, tab: number, osNow: boolean) {
  if (state.htmlTab === tab) {
    return { state, effects: NONE };
  }
  if (state.htmlTab !== null) {
    // Another tab takes over: the window is already in fullscreen with its chrome hidden.
    return { state: { htmlTab: tab, osBefore: state.osBefore }, effects: { ...NONE, exitHtmlOf: state.htmlTab } };
  }
  return {
    state: { htmlTab: tab, osBefore: osNow },
    effects: { exitHtmlOf: null, setOs: osNow ? null : true, chromeHidden: true },
  };
}

function leave(state: FullscreenState, exitHtmlOf: number | null) {
  return {
    state: INITIAL_FULLSCREEN,
    effects: { exitHtmlOf, setOs: state.osBefore ? null : false, chromeHidden: false },
  };
}
