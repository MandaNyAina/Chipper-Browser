/**
 * The tabs: one web page per tab, in a view that fills the area under the toolbar. Owns the
 * tab list, which tab is active, navigation, the popup policy, favicons and history recording.
 *
 * Ported from `chipper-app::tabs`. Every URL a page asks for goes through the blocklist and
 * the popup policy of `shared/popups`; the pages themselves only get what the policy allows.
 */

import { WebContentsView, app, type WebContents } from "electron";
import { resolveInput } from "../shared/address";
import { iconCandidates } from "../shared/favicon";
import { INITIAL_FULLSCREEN, reduceFullscreen, type FullscreenEvent } from "../shared/fullscreen";
import { LruCache } from "../shared/lru";
import { type NavigationAttempt, NavigationFence } from "../shared/navigation-fence";
import { clipText } from "../shared/text";
import { PopupPolicy } from "../shared/popup-policy";
import { closeOnBlockedNavigation, tabToActivateAfterClose } from "../shared/popups";
import type { AdEngine } from "./ad-engine";
import { type AgentControl, controlTab } from "./agent/agent-tab";
import type { AgentTab } from "./agent/coordinator";
import { AGENT_VIEW_PREFERENCES } from "./agent/driver";
import { type InputSource, isPress, type SeenInput } from "./agent/own-inputs";
import { fetchIcon } from "./favicon-fetch";
import type { BookmarkStore } from "./stores/bookmark-store";
import type { BlocklistStore } from "./stores/blocklist-store";
import type { HistoryStore } from "./stores/history-store";
import { viewPreferences } from "./web-preferences";
import type { TabHost } from "./window";

/** The new-tab page. */
export const HOME_URL = "chipper://home/";
/** The history page. */
export const HISTORY_URL = "chipper://history/";
/** The blocklist page. */
export const BLOCKLIST_URL = "chipper://blocklist/";
/** The agent's settings page. */
export const SETTINGS_URL = "chipper://settings/";
/** The library of saved actions and tests. */
export const LIBRARY_URL = "chipper://library/";

/** Longest tab title sent to the toolbar, in characters: a page controls its title. */
const MAX_TITLE_CHARS = 500;
/** A click or key press keeps its transient user activation for about this long. */
const GESTURE_WINDOW_MS = 5000;
/** Icons kept by URL, so a site's icon is downloaded once, not for every tab and navigation. */
const ICON_CACHE_SIZE = 64;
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
  /** Another tab came to the front: what was shown about the one before no longer holds. */
  readonly switched?: () => void;
  readonly host: TabHost;
  readonly preloadPath: string;
  /** Arguments of the preload in every tab. */
  readonly preloadArguments?: readonly string[];
  readonly blocklist: BlocklistStore;
  readonly bookmarks: BookmarkStore;
  readonly history: HistoryStore;
  /** The ad engine, asked about the target of every popup, and about what the agent sends. */
  readonly ads: Pick<AdEngine, "shouldBlockPopup" | "shouldBlock">;
  /** Shows a short message in the toolbar. */
  readonly notify: (text: string) => void;
  /** Receives the whole tab list after every change (coalesced). */
  readonly changed: (tabs: readonly TabInfo[]) => void;
  /** The user clicked, typed or navigated in a tab of the agent. */
  readonly userActed?: (webContentsId: number) => void;
}

/** The tabs of one {@link AgentTab}: the first one and the popups opened from it, oldest first. */
interface AgentGroup {
  readonly tabs: Tab[];
  /** The user clicked, typed or navigated in one: they are not to be closed. */
  used: boolean;
  /** The user has them: nothing is recorded, in a popup that comes meanwhile either. */
  held: boolean;
  /** Keeps them from leaving a read account by themselves. */
  readonly fence: NavigationFence;
  /** Tests only: pages of this computer may be seen. */
  readonly allowLoopback: boolean;
}

/** What makes a tab one of the agent's. */
interface AgentHold {
  readonly control: AgentControl;
  readonly group: AgentGroup;
  /** Presses the agent sent: each may open one popup, like the user's. */
  presses: number;
  /** The last press in the tab was the agent's: a popup it opens is the agent's too. */
  pressedLast: boolean;
  /** Stops watching the tab for what the user does in it. */
  unwatch: () => void;
}

interface Tab {
  readonly id: number;
  readonly view: WebContentsView;
  /** `view.webContents.id`, kept so the id index can be cleaned after the contents is gone. */
  readonly contentsId: number;
  readonly openerId: number | null;
  /** Opened by a page and not yet driven by the user (address bar, back, forward, reload). */
  untouchedPopup: boolean;
  /** The main frame finished loading at least once. */
  loaded: boolean;
  favicon: string;
  /** Bumped on every main-frame navigation and every icon lookup: a late download is dropped. */
  faviconGeneration: number;
  /** When the user, or the agent, last clicked or typed in the page, in ms since the epoch. */
  lastInputAt: number;
  /** The same, for the user alone. */
  lastUserInputAt: number;
  /** `null` for the user's own tabs: the agent never gets hold of one. */
  agent: AgentHold | null;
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
  /** Tab id of every tab's web contents id (the request filter and the bridge ask by it). */
  private readonly byContents = new Map<number, number>();
  private readonly icons = new LruCache<string, string>(ICON_CACHE_SIZE);
  /**
   * By web contents id, the fence of each tab the agent holds, or held and the user did not act in
   * since. Kept past `close`: a tab whose request is being stopped is still there.
   */
  private readonly fences = new Map<number, NavigationFence>();
  private fullscreen = INITIAL_FULLSCREEN;
  private order: number[] = [];
  /** The requests of the agent being stopped, those of closed tabs included. */
  private readonly stopping = new Set<Promise<void>>();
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
    return this.byContents.get(webContentsId) ?? null;
  }

  /** Whether a document load of this web contents may leave. The user's own tabs have no fence. */
  allowsNavigation(webContentsId: number, attempt: NavigationAttempt): boolean {
    return this.fences.get(webContentsId)?.passes(attempt) ?? true;
  }

  /** URL and title of the foreground tab. */
  activePage(): { readonly url: string; readonly title: string } | null {
    const tab = this.activeTab();
    return tab === undefined ? null : { url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle() };
  }

  /** The web addresses of the user's own tabs, in their order. Those of the agent end with its task. */
  userAddresses(): string[] {
    return this.order.flatMap((id) => {
      const tab = this.tabs.get(id);
      return tab?.agent === null ? [tab.view.webContents.getURL()] : [];
    });
  }

  /** Opens a tab and returns its id. */
  create(options: CreateOptions = {}): number {
    const tab = this.addTab(options, false);
    if (options.background !== true) {
      this.activate(tab.id);
    }
    this.load(tab, options.url ?? HOME_URL);
    this.scheduleChanged();
    return tab.id;
  }

  /**
   * Opens a tab for the agent, behind the one the user looks at. A popup the agent opens from it
   * becomes the current one, until it closes.
   */
  createAgentTab(allowLoopback = false): AgentTab {
    const first = this.addTab({}, true);
    const group: AgentGroup = { tabs: [], used: false, held: false, fence: new NavigationFence(), allowLoopback };
    this.holdForAgent(first, group);
    this.scheduleChanged();
    const current = (): Tab => group.tabs.findLast((tab) => this.tabs.has(tab.id)) ?? first;
    const controlOf = (tab: Tab): AgentControl => {
      if (tab.agent === null) {
        throw new Error("not a tab of the agent");
      }
      return tab.agent.control;
    };
    return {
      get webContentsId() {
        return current().contentsId;
      },
      get driver() {
        return controlOf(current()).driver;
      },
      owns: (contentsId) => group.tabs.some((tab) => tab.contentsId === contentsId),
      closed: () => !this.tabs.has(current().id),
      arm: (tainted, allowed, approved) => {
        group.fence.arm(tainted, allowed, approved);
      },
      raise: () => {
        group.fence.raise();
      },
      takeStopped: () => group.fence.takeStopped(),
      isLoading: () => {
        const { webContents } = current().view;
        // Undefined once the contents are destroyed.
        const isAlive = (webContents as WebContents | undefined)?.isDestroyed() === false;
        return isAlive && webContents.isLoadingMainFrame();
      },
      // A click in a popup may send from the page behind it, and the other way round.
      pendingBetween: (from, lastFrom, to, forText) => group.tabs.some((tab) => this.tabs.has(tab.id) && tab.agent?.control.requests.pendingBetween(from, lastFrom, to, Date.now(), forText) === true),
      hold: (on) => {
        group.held = on;
        for (const tab of group.tabs) {
          tab.agent?.control.hold(on);
        }
      },
      release: () => {
        this.releaseGroup(group);
      },
    };
  }

  /** The agent is done with these tabs: they close, or become ordinary ones when the user is in one. */
  private releaseGroup(group: AgentGroup): void {
    const open = group.tabs.filter((tab) => this.tabs.has(tab.id) && tab.agent !== null);
    const keep = group.used || open.some((tab) => tab.id === this.active);
    for (const tab of open) {
      if (keep) {
        this.giveBack(tab);
      } else {
        this.close(tab.id);
      }
    }
  }

  /** `disableDialogs` cannot be undone: the page still cannot show a dialog of its own. */
  private giveBack(tab: Tab): void {
    if (tab.agent !== null) {
      void this.stopRequest(tab.agent.control);
      tab.agent.control.release();
      tab.agent.unwatch();
    }
    tab.agent = null;
    tab.view.webContents.setBackgroundThrottling(true);
    if (tab.id !== this.active) {
      tab.view.setVisible(false);
      this.deps.host.window.contentView.addChildView(tab.view); // No longer behind all others.
    }
  }

  /** What decides whether a page may ask for a passkey, or `null` when it is not in a tab. */
  passkeyFacts(webContentsId: number): { readonly isActive: boolean; readonly lastInputAt: number } | null {
    const id = this.idOfWebContents(webContentsId);
    const tab = id === null ? undefined : this.tabs.get(id);
    return tab === undefined ? null : { isActive: tab.id === this.active, lastInputAt: tab.lastUserInputAt };
  }

  private addTab(options: CreateOptions, forAgent: boolean): Tab {
    const id = this.nextId++;
    const preferences = { ...viewPreferences({ preload: this.deps.preloadPath, devTools: !app.isPackaged }), additionalArguments: [...(this.deps.preloadArguments ?? [])] };
    const view = new WebContentsView({
      webPreferences: forAgent ? { ...preferences, ...AGENT_VIEW_PREFERENCES, backgroundThrottling: false } : preferences,
    });
    const openerId = options.openerId ?? null;
    const tab: Tab = {
      id,
      view,
      contentsId: view.webContents.id,
      openerId,
      untouchedPopup: openerId !== null,
      loaded: false,
      favicon: "",
      faviconGeneration: 0,
      lastInputAt: 0,
      lastUserInputAt: 0,
      agent: null,
    };
    this.tabs.set(id, tab);
    this.byContents.set(tab.contentsId, id);
    this.order.push(id);
    if (forAgent) {
      this.sink(tab);
    } else {
      view.setVisible(false);
      this.deps.host.window.contentView.addChildView(view);
    }
    this.wire(tab);
    return tab;
  }

  /** Puts a tab of the agent behind all others. Not hidden: a hidden page is not drawn. */
  private sink(tab: Tab): void {
    this.deps.host.window.contentView.addChildView(tab.view, 0);
    tab.view.setBounds(this.deps.host.tabArea());
    tab.view.setVisible(true);
  }

  private holdForAgent(tab: Tab, group: AgentGroup): void {
    const control = controlTab(
      tab.view.webContents,
      {
        isListed: (url) => this.deps.blocklist.isBlockedAddress(url),
        // As the request filter will ask when the page fetches it.
        isAd: (url, pageUrl) => this.deps.ads.shouldBlock({ id: 0, url, method: "GET", resourceType: "xhr", referrer: pageUrl, timestamp: Date.now(), uploadData: [] }),
      },
      () => {
        if (tab.agent !== null) {
          tab.agent.presses += 1;
          tab.agent.pressedLast = true;
        }
        tab.lastInputAt = Date.now();
      },
      group.allowLoopback,
    );
    control.hold(group.held);
    group.tabs.push(tab);
    this.fences.set(tab.contentsId, group.fence);
    tab.agent = { control, group, presses: 0, pressedLast: false, unwatch: () => undefined };
    tab.agent.unwatch = this.watchUser(tab, tab.agent);
  }

  /**
   * Tells when the user acts in a tab of the agent. No event reports every input: mouse events in a
   * frame of another site only come as `before-mouse-event`. Returns what stops it.
   */
  private watchUser(tab: Tab, agent: AgentHold): () => void {
    const { webContents } = tab.view;
    const seen = (source: InputSource, input: SeenInput): void => {
      if (tab.agent === agent && isPress(input) && !agent.control.inputs.claims(source, input)) {
        agent.pressedLast = false;
        agent.group.used = true;
        agent.group.fence.lift();
        this.deps.userActed?.(tab.contentsId);
      }
    };
    const onInput = (_event: unknown, input: SeenInput): void => {
      seen("input-event", input);
    };
    const onMouse = (_event: unknown, input: SeenInput): void => {
      seen("before-mouse-event", input);
    };
    const onKey = (_event: unknown, input: SeenInput): void => {
      seen("before-input-event", input);
    };
    webContents.on("input-event", onInput);
    webContents.on("before-mouse-event", onMouse);
    webContents.on("before-input-event", onKey);
    return () => {
      webContents.off("input-event", onInput);
      webContents.off("before-mouse-event", onMouse);
      webContents.off("before-input-event", onKey);
    };
  }

  /** The user sends a tab somewhere from the toolbar: it is theirs to drive. */
  private takeOver(tab: Tab): void {
    tab.untouchedPopup = false;
    this.releaseFence(tab);
    if (tab.agent !== null) {
      tab.agent.group.fence.lift();
      tab.agent.group.used = true;
      this.deps.userActed?.(tab.contentsId);
    }
  }

  /** A tab the agent has let go of is the user's for good once they act in it. */
  private releaseFence(tab: Tab): void {
    if (tab.agent === null) {
      this.fences.delete(tab.contentsId);
    }
  }

  /** Brings a tab to the foreground. */
  activate(id: number): void {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    this.runFullscreen({ kind: "tab-activated", tab: id });
    const previous = this.active === null ? undefined : this.tabs.get(this.active);
    if (previous !== undefined && previous !== tab) {
      if (previous.agent === null) {
        previous.view.setVisible(false);
      } else {
        this.sink(previous);
      }
    }
    this.active = id;
    this.deps.switched?.();
    if (tab.agent !== null) {
      this.deps.host.window.contentView.addChildView(tab.view); // Back above the others.
    }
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
    this.byContents.delete(tab.contentsId);
    this.popups.forget(id);
    this.order = this.order.filter((other) => other !== id);
    this.runFullscreen({ kind: "tab-closed", tab: id });
    this.deps.host.window.contentView.removeChildView(tab.view);
    this.closeContents(tab);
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

  /** Stops the requests that the agent sends from any tab, closed ones included, before the app quits. Ends after a while in any case. */
  async stopSending(): Promise<void> {
    for (const { agent } of this.tabs.values()) {
      if (agent !== null) {
        void this.stopRequest(agent.control);
      }
    }
    await Promise.all(this.stopping);
  }

  private stopRequest(control: AgentControl): Promise<void> | null {
    const stopping = control.stopSending();
    if (stopping !== null) {
      this.stopping.add(stopping);
      void stopping.finally(() => this.stopping.delete(stopping));
    }
    return stopping;
  }

  /** At once, unless the agent is sending a request: closing would let go of one that is held back. */
  private closeContents({ agent, view }: Tab): void {
    const stopping = agent === null ? null : this.stopRequest(agent.control);
    if (stopping === null) {
      view.webContents.close();
      return;
    }
    const { webContents } = view;
    void stopping.finally(() => {
      if (!webContents.isDestroyed()) {
        webContents.close();
      }
    });
  }

  /** The user typed `input` in the address bar of tab `id`. */
  navigate(id: number, input: string): void {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    this.takeOver(tab);
    this.load(tab, resolveInput(input));
  }

  /** Loads a URL our own code computed (never one a page sent) in tab `id`. */
  loadTrusted(id: number, url: string): void {
    const tab = this.tabs.get(id);
    if (tab !== undefined) {
      this.takeOver(tab);
      this.load(tab, url);
    }
  }

  /** Shows one of our pages: the tab that already shows it, else a new tab. */
  openInternal(url: string): void {
    for (const tab of this.tabs.values()) {
      if (tab.view.webContents.getURL().split("#")[0] === url) {
        this.activate(tab.id);
        // Its lists are read again when it gets the focus. One that is in front and has it already would not be told.
        tab.view.webContents.executeJavaScript('window.dispatchEvent(new Event("focus"))').catch(() => {
          // The page is gone, or loads again: then it reads them anyway.
        });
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
      if (this.deps.blocklist.isBlockedAddress(tab.view.webContents.getURL())) {
        this.close(tab.id);
      }
    }
  }

  /** Places the pages that are drawn under the toolbar (after a resize or a layout change). */
  relayout(): void {
    for (const tab of this.tabs.values()) {
      if (tab.id === this.active || tab.agent !== null) {
        tab.view.setBounds(this.deps.host.tabArea());
      }
    }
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
      title: clipText(contents.getTitle(), MAX_TITLE_CHARS),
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
      this.takeOver(tab);
      command(tab.view.webContents);
    }
  }

  /** Loads `url` unless the user's blocklist lists it. */
  private load(tab: Tab, url: string): void {
    if (this.deps.blocklist.isBlockedAddress(url)) {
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
    // A load that failed ends on an error page under the address asked for: not a page visited.
    let failed: string | null = null;
    contents.on("page-title-updated", (_event, title) => {
      if (contents.getURL() !== failed) {
        this.deps.history.setTitle(contents.getURL(), title);
      }
      changed();
    });
    contents.on("did-finish-load", () => {
      tab.loaded = true;
      if (contents.getURL() !== failed) {
        this.deps.history.visit(contents.getURL(), contents.getTitle());
      }
      changed();
    });
    contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        failed = null;
        tab.faviconGeneration += 1;
        tab.favicon = "";
      }
    });
    contents.on("page-favicon-updated", (_event, favicons) => {
      void this.updateFavicon(tab, favicons);
    });
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      // -3: replaced by another load, which shows no error page.
      if (isMainFrame && code !== -3) {
        failed = url;
      }
      if (isMainFrame && !SILENT_LOAD_ERRORS.has(code)) {
        this.deps.notify(`Could not load the page: ${description}`);
      }
    });
    contents.on("render-process-gone", () => {
      this.deps.notify("This tab crashed. Reload it to try again.");
    });
    contents.on("input-event", (_event, input) => {
      // The agent's presses are counted when they are sent.
      if (USER_GESTURE_INPUTS.has(input.type) && tab.agent?.control.inputs.isSending(input) !== true) {
        this.releaseFence(tab);
        tab.lastInputAt = Date.now();
        tab.lastUserInputAt = tab.lastInputAt;
        this.inputCount += 1;
      }
    });
    contents.on("enter-html-full-screen", () => {
      if (tab.agent !== null && tab.id !== this.active) {
        // The agent's click let a page behind ask for it: the user's window is not its to take.
        leaveFullscreen(contents);
        return;
      }
      this.runFullscreen({ kind: "html-enter", tab: tab.id, osNow: this.deps.host.isOsFullscreen() });
    });
    contents.on("leave-html-full-screen", () => {
      this.runFullscreen({ kind: "html-leave", tab: tab.id });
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
        isBlocked: (target) => this.deps.blocklist.isBlocked(target),
        adBlocked: this.deps.ads.shouldBlockPopup(url, opener.view.webContents.getURL()),
        input: this.inputCount + (opener.agent?.presses ?? 0),
      },
      now,
    );
    if (verdict.kind === "allow" && opener.agent?.pressedLast === true) {
      this.openForAgent(opener, opener.agent, url);
    } else if (verdict.kind === "allow") {
      this.create({ url, openerId: opener.id, background: disposition === "background-tab" });
    } else if ("notify" in verdict && verdict.notify) {
      this.deps.notify(verdict.kind === "deny-no-gesture" ? "Pop-up blocked: the page opened it without a click" : "Pop-up blocked: one at a time");
    }
  }

  /** A popup the agent's own click opened. It comes to the front only where the user is watching. */
  private openForAgent(opener: Tab, agent: AgentHold, url: string): void {
    if (!agent.group.fence.passes({ url, method: "GET", isMainFrame: true, redirectedFrom: null })) {
      return; // No tab for a page that may not load: the agent is asked about it from where it is.
    }
    const tab = this.addTab({ openerId: opener.id }, true);
    this.holdForAgent(tab, agent.group);
    if (opener.id === this.active) {
      this.activate(tab.id);
    }
    tab.agent?.control.load(url).catch(() => {
      // `did-fail-load` reports it, and the agent sees what is on the page.
    });
    this.scheduleChanged();
  }

  /** Feeds the fullscreen reducer and runs what it decides (see `shared/fullscreen`). */
  private runFullscreen(event: FullscreenEvent): void {
    const { state, effects } = reduceFullscreen(this.fullscreen, event);
    this.fullscreen = state;
    if (effects.exitHtmlOf !== null) {
      const owner = this.tabs.get(effects.exitHtmlOf);
      if (owner !== undefined && !owner.view.webContents.isDestroyed()) {
        leaveFullscreen(owner.view.webContents);
      }
    }
    if (effects.setOs !== null || effects.chromeHidden !== null) {
      this.deps.host.applyFullscreen({ setOs: effects.setOs, chromeHidden: effects.chromeHidden });
    }
  }

  /**
   * Fetches the page's icon: the first candidate that works, from the cache when it was seen
   * before. A result is dropped when the tab closed or navigated to another page meanwhile
   * (the generation moved), so a slow download never puts page A's icon on page B.
   */
  private async updateFavicon(tab: Tab, candidates: readonly string[]): Promise<void> {
    const urls = iconCandidates(candidates, (candidate) => this.deps.blocklist.isBlockedAddress(candidate));
    tab.faviconGeneration += 1;
    const generation = tab.faviconGeneration;
    for (const url of urls) {
      const dataUrl = this.icons.get(url) ?? (await fetchIcon(url));
      if (!this.tabs.has(tab.id) || tab.faviconGeneration !== generation) {
        return;
      }
      if (dataUrl !== null) {
        this.icons.set(url, dataUrl);
        if (dataUrl !== tab.favicon) {
          tab.favicon = dataUrl;
          this.scheduleChanged();
        }
        return;
      }
    }
  }
}

function leaveFullscreen(contents: WebContents): void {
  // Electron has no exit call for HTML fullscreen: the top document's `exitFullscreen`
  // unwinds the whole stack, iframes (where video players live) included.
  contents.executeJavaScript("document.exitFullscreen()").catch(() => {
    // Nothing was fullscreen any more, or the page is going away: nothing to undo.
  });
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "this page";
  }
}
