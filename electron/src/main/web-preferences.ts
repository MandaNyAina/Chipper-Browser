/**
 * The `webPreferences` of every view we create. One place, so a view cannot be made with a
 * weaker setting by accident, and a test can pin all of them.
 */

import type { WebPreferences } from "electron";

/** What differs between views. */
export interface ViewOptions {
  /** The script that gives our own pages their bridge. */
  readonly preload: string;
  /** DevTools may open (unpackaged builds only). */
  readonly devTools: boolean;
  /** A tab shows websites: no spell checking sends nothing to anyone. */
  readonly spellcheck?: boolean;
}

/** Hardened preferences for the toolbar and for tabs (they differ only in what loads in them). */
export function viewPreferences(options: ViewOptions): WebPreferences {
  return {
    preload: options.preload,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    experimentalFeatures: false,
    enableBlinkFeatures: "",
    plugins: false,
    safeDialogs: true,
    navigateOnDragDrop: false,
    devTools: options.devTools,
    spellcheck: options.spellcheck ?? false,
  };
}
