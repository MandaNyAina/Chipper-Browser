/**
 * The window must be in OS fullscreen only when the user asked for it (F11 or
 * the chrome button). If it enters OS fullscreen while an HTML fullscreen is
 * active and the user did not ask, that is Electron's default reaction to
 * element.requestFullscreen() and must be undone.
 */
export function shouldRevertOsFullscreen(userRequested: boolean, htmlFullscreen: boolean): boolean {
  return htmlFullscreen && !userRequested;
}

/**
 * Pure state machine for HTML fullscreen (video, element.requestFullscreen()) and the
 * user's OS-fullscreen requests. tabs.ts feeds it events and applies the returned effects.
 */
export interface FullscreenState {
  /** Tab whose page currently holds an HTML fullscreen. */
  htmlTabId: number | null;
  /** True only while OS fullscreen was asked for by the user (F11, chrome button, menu, green button). */
  userOsFullscreen: boolean;
}

export type FullscreenEvent =
  | { type: 'enter-html'; tabId: number }
  | { type: 'leave-html'; tabId: number }
  | { type: 'activate'; tabId: number }
  /** A tab was closed, its renderer crashed, or its webContents was destroyed. */
  | { type: 'tab-gone'; tabId: number }
  | { type: 'user-os-request'; enter: boolean }
  | { type: 'os-entered'; activeId: number }
  | { type: 'os-left' };

export interface FullscreenEffects {
  /** Undo an OS fullscreen the user did not ask for. */
  revertOs: boolean;
  /** Ask the page of this tab to leave HTML fullscreen (its tab was hidden). */
  exitHtmlIn: number | null;
}

export const initialFullscreenState: FullscreenState = { htmlTabId: null, userOsFullscreen: false };

export function isHtmlFullscreenActive(s: FullscreenState, activeId: number): boolean {
  return s.htmlTabId !== null && s.htmlTabId === activeId;
}

export function reduceFullscreen(
  s: FullscreenState,
  e: FullscreenEvent,
): { state: FullscreenState; effects: FullscreenEffects } {
  const fx: FullscreenEffects = { revertOs: false, exitHtmlIn: null };
  switch (e.type) {
    case 'enter-html':
      return { state: { ...s, htmlTabId: e.tabId }, effects: fx };
    case 'leave-html':
    case 'tab-gone':
      return { state: s.htmlTabId === e.tabId ? { ...s, htmlTabId: null } : s, effects: fx };
    case 'activate':
      if (s.htmlTabId !== null && s.htmlTabId !== e.tabId) {
        return { state: { ...s, htmlTabId: null }, effects: { ...fx, exitHtmlIn: s.htmlTabId } };
      }
      return { state: s, effects: fx };
    case 'user-os-request':
      return { state: { ...s, userOsFullscreen: e.enter }, effects: fx };
    case 'os-entered': {
      const html = isHtmlFullscreenActive(s, e.activeId);
      if (shouldRevertOsFullscreen(s.userOsFullscreen, html)) return { state: s, effects: { ...fx, revertOs: true } };
      // Entered by another route (green button, menu role) with no HTML fullscreen: a user request.
      return { state: html ? s : { ...s, userOsFullscreen: true }, effects: fx };
    }
    case 'os-left':
      return { state: { ...s, userOsFullscreen: false }, effects: fx };
  }
}
