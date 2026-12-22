/**
 * The browser window: a native window holding the toolbar view on top and, below it, the page
 * of the active tab. Also the one place that knows the layout and talks to the toolbar.
 */

import { BaseWindow, WebContentsView, app, type Rectangle } from "electron";
import { viewPreferences } from "./web-preferences";

/** Height used until the toolbar page tells us its real one, in pixels. */
const FALLBACK_TOOLBAR_HEIGHT = 88;
/** Room the tab strip leaves for the macOS traffic lights, in CSS pixels. */
const LIGHTS_INSET = 80;

/** What the tab manager needs from the window. */
export interface TabHost {
  readonly window: BaseWindow;
  /** The area under the toolbar where a tab's page goes. */
  tabArea(): Rectangle;
  /** Whether the window is in the OS's fullscreen right now. */
  isOsFullscreen(): boolean;
  /** Runs what the fullscreen reducer decided (see `shared/fullscreen`); `null` leaves it as is. */
  applyFullscreen(effects: { readonly setOs: boolean | null; readonly chromeHidden: boolean | null }): void;
}

/** The window, its toolbar, and the layout between them. */
export class AppWindow implements TabHost {
  readonly window: BaseWindow;
  readonly toolbar: WebContentsView;
  private toolbarHeight = FALLBACK_TOOLBAR_HEIGHT;
  private htmlFullscreen = false;
  private readonly toolbarLoaded: Promise<void>;
  private layoutListener: (() => void) | null = null;

  /** @param preloadPath the script that gives our own pages their bridge */
  constructor(preloadPath: string) {
    this.window = new BaseWindow({
      width: 1280,
      height: 820,
      minWidth: 480,
      minHeight: 320,
      title: "Chipper Browser",
      titleBarStyle: "hidden",
      trafficLightPosition: { x: 14, y: 14 },
      backgroundColor: "#ffffff",
    });
    this.toolbar = new WebContentsView({
      webPreferences: viewPreferences({ preload: preloadPath, devTools: !app.isPackaged }),
    });
    this.window.contentView.addChildView(this.toolbar);
    this.toolbarLoaded = new Promise((resolve) => {
      this.toolbar.webContents.once("did-finish-load", () => {
        resolve();
      });
    });
    this.toolbar.webContents.loadURL("chipper://ui/").catch(() => {
      // The toolbar is our own page: if it cannot load there is nothing to recover to, and the
      // empty window tells the user something is wrong. The error itself is logged by Chromium.
    });
    this.window.on("resize", () => {
      this.layoutToolbar();
      this.layoutListener?.();
    });
    this.measureToolbar().catch(() => {
      // The toolbar went away before it was measured: the fallback height stays.
    });
    this.layoutToolbar();
  }

  /** Calls `listener` whenever the area of the tab pages changes. */
  onLayoutChange(listener: () => void): void {
    this.layoutListener = listener;
  }

  tabArea(): Rectangle {
    const { width, height } = this.window.getContentBounds();
    const top = this.htmlFullscreen ? 0 : this.toolbarHeight;
    return { x: 0, y: top, width, height: Math.max(0, height - top) };
  }

  isOsFullscreen(): boolean {
    return this.window.isFullScreen();
  }

  applyFullscreen(effects: { readonly setOs: boolean | null; readonly chromeHidden: boolean | null }): void {
    if (effects.setOs !== null) {
      this.window.setFullScreen(effects.setOs);
    }
    if (effects.chromeHidden !== null) {
      this.htmlFullscreen = effects.chromeHidden;
      this.toolbar.setVisible(!effects.chromeHidden);
      this.emit({ type: "chrome.changed", lights_inset: effects.chromeHidden ? 0 : LIGHTS_INSET });
    }
    this.layoutToolbar();
    this.layoutListener?.();
  }

  /** Toggles the macOS fullscreen of the window itself. */
  toggleFullscreen(): void {
    this.window.setFullScreen(!this.window.isFullScreen());
  }

  /**
   * Pushes an event to the toolbar page. The payload is serialized with `JSON.stringify`,
   * never concatenated: page-derived strings (titles, URLs) cannot become code.
   */
  emit(event: unknown): void {
    void this.toolbarLoaded
      .then(() => this.toolbar.webContents.executeJavaScript(`window.__chipper&&window.__chipper.onEvent(${JSON.stringify(event)});`))
      .catch(() => {
        // The toolbar is gone while the window closes: nobody is left to tell.
      });
  }

  /** Brings the window to the front (a second launch of the app asks for it). */
  focus(): void {
    if (this.window.isMinimized()) {
      this.window.restore();
    }
    this.window.show();
    this.window.focus();
  }

  /** Puts the keyboard focus in the address field (Cmd+L). */
  focusAddress(): void {
    this.toolbar.webContents.focus();
    void this.toolbar.webContents
      .executeJavaScript("(() => { const a = document.getElementById('address'); a?.focus(); a?.select(); })()")
      .catch(() => undefined); // The toolbar may be closing.
  }

  private layoutToolbar(): void {
    const { width } = this.window.getContentBounds();
    this.toolbar.setBounds({ x: 0, y: 0, width, height: this.toolbarHeight });
  }

  /** Reads the real height of the toolbar's header once the page is up. */
  private async measureToolbar(): Promise<void> {
    await this.toolbarLoaded;
    const height: unknown = await this.toolbar.webContents.executeJavaScript(
      "document.querySelector('.chrome')?.getBoundingClientRect().height ?? 0",
    );
    if (typeof height === "number" && height >= 40 && height <= 240) {
      this.toolbarHeight = Math.ceil(height);
      this.layoutToolbar();
      this.layoutListener?.();
    }
    this.emit({ type: "chrome.changed", lights_inset: LIGHTS_INSET });
  }
}
