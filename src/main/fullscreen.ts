/**
 * The window must be in OS fullscreen only when the user asked for it (F11 or
 * the chrome button). If it enters OS fullscreen while an HTML fullscreen is
 * active and the user did not ask, that is Electron's default reaction to
 * element.requestFullscreen() and must be undone.
 */
export function shouldRevertOsFullscreen(userRequested: boolean, htmlFullscreen: boolean): boolean {
  return htmlFullscreen && !userRequested;
}
