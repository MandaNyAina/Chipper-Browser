/**
 * The tabs: one web page per tab, in a view that fills the area under the toolbar. Owns the
 * tab list, which tab is active, navigation, the popup policy, favicons and history recording.
 *
 * Ported from `chipper-app::tabs`. Every URL a page asks for goes through the blocklist and
 * the popup policy of `shared/popups`; the pages themselves only get what the policy allows.
 */

import { WebContentsView, nativeImage, net, type WebContents } from "electron";
import { resolveInput } from "../shared/address";
import { pickIconUrl, pngDataUrl } from "../shared/favicon";
import { PopupPolicy } from "../shared/popup-policy";
import { closeOnBlockedNavigation, tabToActivateAfterClose } from "../shared/popups";
import type { AdEngine } from "./ad-engine";
import type { BookmarkStore } from "./stores/bookmark-store";
import type { BlocklistStore } from "./stores/blocklist-store";
import type { HistoryStore } from "./stores/history-store";
import type { TabHost } from "./window";

/** The new-tab page. */
export const HOME_URL = "chipper://home/";
/** The history page. */
export const HISTORY_URL = "chipper://history/";
/** The blocklist page. */
export const BLOCKLIST_URL = "chipper://blocklist/";

/** A click or key press keeps its transient user activation for about this long. */
const GESTURE_WINDOW_MS = 5000;
/** Largest favicon downloaded, in bytes. */
const MAX_FAVICON_BYTES = 512 * 1024;
/** Time allowed to download a favicon. */
const FAVICON_TIMEOUT_MS = 5000;
/** Chromium's net error codes we do not report: aborted by us, or blocked by us. */
const SILENT_LOAD_ERRORS: ReadonlySet<number> = new Set([-3, -20]);
/** The input events that count as the user asking for something (a page cannot fake them). */
const USER_GESTURE_INPUTS: ReadonlySet<string> = new Set(["mouseDown", "keyDown", "rawKeyDown"]);

/** One tab as the toolbar shows it (the `tabs.changed` payload entry). */
export interface TabInfo {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** The tab's URL is in the bookmarks (the toolbar's star is filled). */
  readonly bookmarked: boolean;
  /** The page's icon as a `data:image/png` URL; empty means "none". */
  readonly favicon: string;
}

/** What the tab manager is built from. */
export interface TabManagerDeps {
  readonly host: TabHost;
  readonly preloadPath: string;
  readonly blocklist: BlocklistStore;
  readonly bookmarks: BookmarkStore;
  readonly history: HistoryStore;
  /** The ad engine, asked about the target of every popup. */
  readonly ads: Pick<AdEngine, "shouldBlockPopup">;
  /** Shows a short message in the toolbar. */
  readonly notify: (text: string) => void;
  /** Receives the whole tab list after every change (coalesced). */
  readonly changed: (tabs: readonly TabInfo[]) => void;
}

interface Tab {
  readonly id: number;
  readonly view: WebContentsView;
  readonly openerId: number | null;
  /** Opened by a page and not yet driven by the user (address bar, back, forward, reload). */
  untouchedPopup: boolean;
  /** The main frame finished loading at least once. */
  loaded: boolean;
  favicon: string;
  /** When the user last clicked or typed in the page, in ms since the epoch. */
  lastInputAt: number;
}

/** Options of {@link TabManager.create}. */
export interface CreateOptions {
  /** What to load; `null` or absent is the home page. */
  readonly url?: string | null;
  /** The tab whose page opened this one. */
  readonly openerId?: number | null;
  /** Open without taking the focus (middle click). */
  readonly background?: boolean;
}

/** The tab list and everything a tab does. */
export class TabManager {
  private readonly tabs = new Map<number, Tab>();
  private order: number[] = [];
  private active: number | null = null;
  private nextId = 1;
  private changeQueued = false;
  private readonly popups = new PopupPolicy();
  /** Real mouse-downs and key-downs received so far (see `shared/popup-policy`). */
  private inputCount = 0;

  constructor(private readonly deps: TabManagerDeps) {
    deps.bookmarks.onChange(() => {
      this.scheduleChanged();
    });
  }

  /** The id of the foreground tab, if any. */
  get activeId(): number | null {
    return this.active;
  }

  /** Whether a tab with this id exists. */
  has(id: number): boolean {
    return this.tabs.has(id);
  }

  /** The id of the tab showing `webContentsId`, if it is one of ours. */
  idOfWebContents(webContentsId: number): number | null {
    for (const tab of this.tabs.values()) {
      if (tab.view.webContents.id === webContentsId) {
        return tab.id;
      }
    }
    return null;
  }

  /** URL and title of the foreground tab. */
  activePage(): { readonly url: string; readonly title: string } | null {
    const tab = this.activeTab();
    return tab === undefined ? null : { url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle() };
  }

  /** Opens a tab and returns its id. */
  create(options: CreateOptions = {}): number {
    const id = this.nextId++;
    const view = new WebContentsView({
      webPreferences: {
        preload: this.deps.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    const openerId = options.openerId ?? null;
    const tab: Tab = { id, view, openerId, untouchedPopup: openerId !== null, loaded: false, favicon: "", lastInputAt: 0 };
    this.tabs.set(id, tab);
    this.order.push(id);
    view.setVisible(false);
    this.deps.host.window.contentView.addChildView(view);
    this.wire(tab);
    if (options.background !== true) {
      this.activate(id);
    }
    this.load(tab, options.url ?? HOME_URL);
    this.scheduleChanged();
    return id;
  }

  /** Brings a tab to the foreground. */
  activate(id: number): void {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    const previous = this.active === null ? undefined : this.tabs.get(this.active);
    if (previous !== undefined && previous !== tab) {
      previous.view.setVisible(false);
    }
    this.active = id;
    tab.view.setBounds(this.deps.host.tabArea());
    tab.view.setVisible(true);
    tab.view.webContents.focus();
    this.scheduleChanged();
  }

  /** Closes a tab; the foreground tab hands the focus to its opener, else to a neighbour. */
  close(id: number): void {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    const wasActive = id === this.active;
    const position = this.order.indexOf(id);
    this.tabs.delete(id);
    this.popups.forget(id);
    this.order = this.order.filter((other) => other !== id);
    this.deps.host.window.contentView.removeChildView(tab.view);
    tab.view.webContents.close();
    if (this.order.length === 0) {
      this.active = null;
      this.create();
      return;
    }
    if (wasActive) {
      const opener = tabToActivateAfterClose({
        closedWasActive: true,
        opener: tab.openerId,
        openerExists: tab.openerId !== null && this.tabs.has(tab.openerId),
      });
      const neighbour = this.order[Math.min(position, this.order.length - 1)];
      const next = opener ?? neighbour;
      if (next !== undefined) {
        this.activate(next);
      }
    }
    this.scheduleChanged();
  }

  /** The user typed `input` in the address bar of tab `id`. */
  navigate(id: number, input: string): void {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    tab.untouchedPopup = false;
    this.load(tab, resolveInput(input));
  }

  /** Loads a URL our own code computed (never one a page sent) in tab `id`. */
  loadTrusted(id: number, url: string): void {
    const tab = this.tabs.get(id);
    if (tab !== undefined) {
      tab.untouchedPopup = false;
      this.load(tab, url);
    }
  }

  /** Shows one of our pages: the tab that already shows it, else a new tab. */
  openInternal(url: string): void {
    for (const tab of this.tabs.values()) {
      if (tab.view.webContents.getURL() === url) {
        this.activate(tab.id);
        return;
      }
    }
    this.create({ url });
  }

  back(id: number): void {
    this.drive(id, (contents) => {
      contents.navigationHistory.goBack();
    });
  }

  forward(id: number): void {
    this.drive(id, (contents) => {
      contents.navigationHistory.goForward();
    });
  }

  reload(id: number): void {
    this.drive(id, (contents) => {
      contents.reload();
    });
  }

  stop(id: number): void {
    this.drive(id, (contents) => {
      contents.stop();
    });
  }

  /** Closes every tab that shows a page the blocklist now lists (after the list changed). */
  closeBlockedTabs(): void {
    for (const tab of [...this.tabs.values()]) {
      if (this.isListed(tab.view.webContents.getURL())) {
        this.close(tab.id);
      }
    }
  }

  /** Places the foreground tab's page under the toolbar (after a resize or a layout change). */
  relayout(): void {
    const tab = this.activeTab();
    tab?.view.setBounds(this.deps.host.tabArea());
  }

  /**
   * A main-frame navigation was cancelled by the blocklist or the ad engine. A tab that never
   * loaded, or a popup the user has not touched yet, is closed (a pop-under hopping through a
   * link shortener); a tab the user drives only gets a notice.
   */
  handleBlockedNavigation(webContentsId: number, url: string): void {
    const id = this.idOfWebContents(webContentsId);
    const tab = id === null ? undefined : this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    if (closeOnBlockedNavigation({ loaded: tab.loaded, untouchedPopup: tab.untouchedPopup })) {
      // Not inside the network callback that reported it: the page is still being torn down.
      setImmediate(() => {
        this.close(tab.id);
      });
    } else {
      this.deps.notify(`Blocked: ${hostOf(url)}`);
    }
  }

  /** The current tab list, as the toolbar shows it. */
  list(): readonly TabInfo[] {
    return this.order.flatMap((id) => {
      const tab = this.tabs.get(id);
      return tab === undefined ? [] : [this.describe(tab)];
    });
  }

  private describe(tab: Tab): TabInfo {
    const contents = tab.view.webContents;
    const url = contents.getURL();
    return {
      id: tab.id,
      title: contents.getTitle(),
      url,
      active: tab.id === this.active,
      loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      bookmarked: this.deps.bookmarks.contains(url),
      favicon: tab.favicon,
    };
  }

  private activeTab(): Tab | undefined {
    return this.active === null ? undefined : this.tabs.get(this.active);
  }

  /** Runs a user navigation command (back, forward, reload, stop): the user now drives the tab. */
  private drive(id: number, command: (contents: WebContents) => void): void {
    const tab = this.tabs.get(id);
    if (tab !== undefined) {
      tab.untouchedPopup = false;
      command(tab.view.webContents);
    }
  }

  private isListed(url: string): boolean {
    try {
      return this.deps.blocklist.isBlocked(new URL(url));
    } catch {
      return false;
    }
  }

  /** Loads `url` unless the user's blocklist lists it. */
  private load(tab: Tab, url: string): void {
    if (this.isListed(url)) {
      this.deps.notify(`Blocked: ${hostOf(url)}`);
      return;
    }
    tab.view.webContents.loadURL(url).catch(() => {
      // A failed or interrupted load is reported by `did-fail-load`, which knows the reason.
    });
  }

  private scheduleChanged(): void {
    if (this.changeQueued) {
      return;
    }
    this.changeQueued = true;
    setImmediate(() => {
      this.changeQueued = false;
      this.deps.changed(this.list());
    });
  }

  /** Subscribes to everything a tab's page can tell us. */
  private wire(tab: Tab): void {
    const contents = tab.view.webContents;
    const changed = (): void => {
      this.scheduleChanged();
    };
    contents.on("did-start-loading", changed);
    contents.on("did-stop-loading", changed);
    contents.on("did-navigate", changed);
    contents.on("did-navigate-in-page", changed);
    contents.on("page-title-updated", (_event, title) => {
      this.deps.history.setTitle(contents.getURL(), title);
      changed();
    });
    contents.on("did-finish-load", () => {
      tab.loaded = true;
      this.deps.history.visit(contents.getURL(), contents.getTitle());
      changed();
    });
    contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        tab.favicon = "";
      }
    });
    contents.on("page-favicon-updated", (_event, favicons) => {
      void this.updateFavicon(tab, favicons);
    });
    contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && !SILENT_LOAD_ERRORS.has(code)) {
        this.deps.notify(`Could not load the page: ${description}`);
      }
    });
    contents.on("render-process-gone", () => {
      this.deps.notify("This tab crashed. Reload it to try again.");
    });
    contents.on("input-event", (_event, input) => {
      if (USER_GESTURE_INPUTS.has(input.type)) {
        tab.lastInputAt = Date.now();
        this.inputCount += 1;
      }
    });
    contents.on("enter-html-full-screen", () => {
      this.deps.host.setHtmlFullscreen(true);
    });
    contents.on("leave-html-full-screen", () => {
      this.deps.host.setHtmlFullscreen(false);
    });
    contents.setWindowOpenHandler(({ url, disposition }) => {
      this.openFromPage(tab, url, disposition);
      return { action: "deny" };
    });
  }

  /**
   * A page asked for a new window. It only opens as one of our tabs, and only when the user
   * just clicked or typed in that page and the target is a web page the blocklist allows:
   * ad scripts open their pop-ups and pop-unders without any gesture.
   */
  private openFromPage(opener: Tab, url: string, disposition: string): void {
    const now = Date.now();
    const verdict = this.popups.decide(
      {
        source: opener.id,
        userGesture: now - opener.lastInputAt <= GESTURE_WINDOW_MS,
        targetUrl: url,
        blocklist: this.deps.blocklist.patterns(),
        adBlocked: this.deps.ads.shouldBlockPopup(url, opener.view.webContents.getURL()),
        input: this.inputCount,
      },
      now,
    );
    if (verdict.kind === "allow") {
      this.create({ url, openerId: opener.id, background: disposition === "background-tab" });
    } else if ("notify" in verdict && verdict.notify) {
      this.deps.notify(verdict.kind === "deny-no-gesture" ? "Pop-up blocked: the page opened it without a click" : "Pop-up blocked: one at a time");
    }
  }

  private async updateFavicon(tab: Tab, candidates: readonly string[]): Promise<void> {
    const url = pickIconUrl(candidates, (candidate) => this.isListed(candidate));
    if (url === null) {
      return;
    }
    const dataUrl = await fetchIcon(url);
    if (dataUrl !== null && this.tabs.has(tab.id) && dataUrl !== tab.favicon) {
      tab.favicon = dataUrl;
      this.scheduleChanged();
    }
  }
}

/** Downloads an icon and returns it as a 32 px PNG data URL, or `null` for anything unusable. */
async function fetchIcon(url: string): Promise<string | null> {
  try {
    const response = await net.fetch(url, { credentials: "omit", signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS) });
    if (!response.ok) {
      return null;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_FAVICON_BYTES) {
      return null;
    }
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) {
      return null;
    }
    return pngDataUrl(image.resize({ width: 32, height: 32, quality: "best" }).toPNG());
  } catch {
    // An icon is decoration: a failed download is simply no icon.
    return null;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "this page";
  }
}
