/**
 * The browser window: a native window holding the toolbar view on top and, below it, the page
 * of the active tab. Also the one place that knows the layout and talks to the toolbar.
 */

import { BaseWindow, WebContentsView, app, type Rectangle } from "electron";
import { computeLayout } from "../shared/layout";
import type { SuggestView } from "./suggestions";
import { viewPreferences } from "./web-preferences";

/** Height used until the toolbar page tells us its real one, in pixels. */
const FALLBACK_TOOLBAR_HEIGHT = 88;
/** Room the tab strip leaves for the macOS traffic lights, in CSS pixels. */
const LIGHTS_INSET = process.platform === "darwin" ? 80 : 0;
/** Elsewhere the system's own title bar stays: our strip has no room for its buttons. */
const FRAME = process.platform === "darwin" ? ({ titleBarStyle: "hidden", trafficLightPosition: { x: 14, y: 14 } } as const) : ({ autoHideMenuBar: true } as const);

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
  /** The agent panel, made the first time it opens. Not a tab: the agent never gets hold of it. */
  private panel: { readonly view: WebContentsView; readonly loaded: Promise<void> } | null = null;
  private panelOpen = false;
  /** The list under the address bar, in a view over the page: the toolbar is too short to hold it. */
  private list: { readonly view: WebContentsView; readonly loaded: Promise<void> } | null = null;

  /** @param preloadPath the script that gives our own pages their bridge */
  constructor(
    private readonly preloadPath: string,
    /** A web link of the panel was clicked: the panel itself never leaves its page. */
    private readonly openLink: (url: string) => void = () => undefined,
  ) {
    this.window = new BaseWindow({
      width: 1280,
      height: 820,
      minWidth: 480,
      minHeight: 320,
      title: "Chipper Browser",
      ...FRAME,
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
      this.layout();
      this.layoutListener?.();
    });
    this.measureToolbar().catch(() => {
      // The toolbar went away before it was measured: the fallback height stays.
    });
    this.layout();
  }

  /** Calls `listener` whenever the area of the tab pages changes. */
  onLayoutChange(listener: () => void): void {
    this.layoutListener = listener;
  }

  tabArea(): Rectangle {
    return this.bounds().tab;
  }

  /** The panel's web contents id, or `null` before it was first opened. */
  get panelContentsId(): number | null {
    return this.panel?.view.webContents.id ?? null;
  }

  get isPanelOpen(): boolean {
    return this.panelOpen;
  }

  /** The list view's web contents id, or `null` before it was first shown. */
  get suggestContentsId(): number | null {
    return this.list?.view.webContents.id ?? null;
  }

  /** The list under the address bar. Never focused: the field keeps the keyboard. */
  readonly suggestView: SuggestView = {
    show: (bounds) => {
      const { view } = this.addList();
      this.window.contentView.addChildView(view); // Above every page, whatever was added since.
      view.setBounds(bounds);
      view.setVisible(true);
    },
    hide: () => {
      this.list?.view.setVisible(false);
    },
    send: (event) => {
      const { view, loaded } = this.addList();
      void loaded
        .then(() => view.webContents.executeJavaScript(`window.__suggest&&window.__suggest.onEvent(${JSON.stringify(event)});`))
        .catch(() => {
          // Gone while the window closes.
        });
    },
  };

  /** Shows or hides the agent panel on the right of the page. */
  setPanel(open: boolean): void {
    this.panelOpen = open;
    const panel = open ? this.addPanel() : this.panel;
    this.layout();
    this.layoutListener?.();
    if (open) {
      void panel?.loaded.then(() => {
        panel.view.webContents.focus();
      });
    } else {
      this.toolbar.webContents.focus();
    }
  }

  /** Pushes an event to the panel page, like {@link emit} for the toolbar. */
  emitToPanel(event: unknown): void {
    const { panel } = this;
    if (panel === null) {
      return;
    }
    void panel.loaded
      .then(() => panel.view.webContents.executeJavaScript(`window.__chipper&&window.__chipper.onEvent(${JSON.stringify(event)});`))
      .catch(() => {
        // The panel is gone while the window closes: nobody is left to tell.
      });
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
    this.layout();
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

  /** A page in HTML fullscreen takes the whole window: no toolbar, no panel. */
  private bounds(): ReturnType<typeof computeLayout> {
    const { width, height } = this.window.getContentBounds();
    return computeLayout(width, height, this.htmlFullscreen ? 0 : this.toolbarHeight, this.panelOpen && !this.htmlFullscreen);
  }

  private layout(): void {
    const { toolbar, panel } = this.bounds();
    this.toolbar.setBounds({ ...toolbar, height: this.toolbarHeight });
    this.panel?.view.setVisible(panel !== null);
    if (panel !== null) {
      this.panel?.view.setBounds(panel);
    }
  }

  private addPanel(): NonNullable<AppWindow["panel"]> {
    if (this.panel !== null) {
      return this.panel;
    }
    const view = new WebContentsView({ webPreferences: viewPreferences({ preload: this.preloadPath, devTools: !app.isPackaged }) });
    this.window.contentView.addChildView(view);
    const loaded = new Promise<void>((resolve) => {
      view.webContents.once("did-finish-load", () => {
        resolve();
      });
    });
    // The navigation itself is refused by the rules of every view (see `main`), already at
    // `will-frame-navigate`: `will-navigate` then never comes.
    view.webContents.on("will-frame-navigate", (event) => {
      if (/^https?:/iu.test(event.url)) {
        this.openLink(event.url);
      }
    });
    view.webContents.loadURL("chipper://agent/").catch(() => {
      // Our own page: nothing to recover to, and Chromium logs why.
    });
    this.panel = { view, loaded };
    return this.panel;
  }

  private addList(): NonNullable<AppWindow["list"]> {
    if (this.list !== null) {
      return this.list;
    }
    // Electron focuses a view when it loads: the address field would lose the keyboard at the first list.
    const view = new WebContentsView({ webPreferences: { ...viewPreferences({ preload: this.preloadPath, devTools: !app.isPackaged }), focusOnNavigation: false } });
    view.setBackgroundColor("#00000000");
    view.setVisible(false);
    this.window.contentView.addChildView(view);
    const loaded = new Promise<void>((resolve) => {
      view.webContents.once("did-finish-load", () => {
        resolve();
      });
    });
    view.webContents.loadURL("chipper://suggest/").catch(() => {
      // Our own page: the field works without the list, and Chromium logs why.
    });
    this.list = { view, loaded };
    return this.list;
  }

  /** Reads the real height of the toolbar's header once the page is up. */
  private async measureToolbar(): Promise<void> {
    await this.toolbarLoaded;
    const height: unknown = await this.toolbar.webContents.executeJavaScript(
      "document.querySelector('.chrome')?.getBoundingClientRect().height ?? 0",
    );
    if (typeof height === "number" && height >= 40 && height <= 240) {
      this.toolbarHeight = Math.ceil(height);
      this.layout();
      this.layoutListener?.();
    }
    this.emit({ type: "chrome.changed", lights_inset: LIGHTS_INSET });
  }
}
