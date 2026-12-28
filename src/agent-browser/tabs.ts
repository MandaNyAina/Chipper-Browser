/**
 * The tabs of the agent: one it works in, one for each test it runs, and the popups they open. Each
 * shows the page at the size asked for. The user only looks at them.
 */

import { randomUUID } from "node:crypto";
import { type Session, session as sessions, WebContentsView } from "electron";
import type { Viewport } from "../shared/library";
import type { PreviewLaunch } from "../shared/preview-launch";
import { mayLeave } from "../shared/preview-network";
import { type AgentControl, controlTab } from "../main/agent/agent-tab";
import { AGENT_VIEW_PREFERENCES, type DriverOptions } from "../main/agent/driver";
import type { AgentTab } from "../main/agent/gate";
import { denyPermissions, type PolicySession, refuseDownloads } from "../main/permissions";
import { viewPreferences } from "../main/web-preferences";
import { closeNetwork } from "./barrier";

interface Tab {
  readonly view: WebContentsView;
  readonly contentsId: number;
  readonly control: AgentControl;
  /** Presses of the agent that did not open a popup yet: each may open one. */
  presses: number;
}

/** A tab, then the popups opened from it, oldest first. All of one session and one size. */
interface Group {
  readonly session: Session;
  readonly tabs: Tab[];
  size: Viewport;
}

export interface TabsDeps {
  readonly launch: PreviewLaunch;
  readonly driver: DriverOptions;
  /** Puts a page in the window, above the others. */
  readonly show: (view: WebContentsView, size: Viewport) => void;
  readonly hide: (view: WebContentsView) => void;
  readonly refused: (url: string, isPage: boolean) => void;
  readonly notify: (text: string) => void;
  readonly changed: () => void;
}

export class PreviewTabs {
  private readonly groups = new Set<Group>();
  private readonly stopping = new Set<Promise<void>>();
  /** Of the tab the agent works in, for as long as the application runs. */
  private readonly own: Session;

  constructor(private readonly deps: TabsDeps) {
    this.own = this.newSession();
  }

  /** In memory only: nothing of a page is left once the application ends. */
  private newSession(): Session {
    const made = sessions.fromPartition(`preview-${randomUUID()}`);
    denyPermissions(made as unknown as PolicySession);
    refuseDownloads(made as unknown as PolicySession, this.deps.notify);
    closeNetwork(made, this.deps.launch, this.deps.refused);
    return made;
  }

  /** `isFresh`: in a session of its own, which no page before has left anything in. */
  open(size: Viewport, isFresh: boolean): AgentTab {
    const group: Group = { session: isFresh ? this.newSession() : this.own, tabs: [], size };
    this.groups.add(group);
    const first = this.addTo(group);
    const current = (): Tab => group.tabs.at(-1) ?? first;
    return {
      get webContentsId() {
        return current().contentsId;
      },
      get driver() {
        return current().control.driver;
      },
      owns: (contentsId) => group.tabs.some((tab) => tab.contentsId === contentsId),
      closed: () => group.tabs.length === 0,
      // There is no account of the user here: nothing to keep a page from leaving.
      arm: () => undefined,
      raise: () => undefined,
      takeStopped: () => null,
      isLoading: () => {
        const tab = group.tabs.at(-1);
        return tab?.view.webContents.isLoadingMainFrame() === true;
      },
      pendingBetween: (from, lastFrom, to, forText) => group.tabs.some(({ control }) => control.requests.pendingBetween(from, lastFrom, to, Date.now(), forText)),
      hold: (on) => {
        for (const { control } of group.tabs) {
          control.hold(on);
        }
      },
      release: () => {
        this.release(group, isFresh);
      },
    };
  }

  /** Of the tab the agent works in, and of its popups. */
  async resize(size: Viewport): Promise<void> {
    for (const group of this.groups) {
      if (group.session === this.own) {
        group.size = size;
        for (const { control, view } of group.tabs) {
          await control.resize(size);
          this.deps.show(view, size);
        }
      }
    }
  }

  /** The address of the page in front. */
  shown(): { readonly url: string; readonly size: Viewport } | null {
    const group = [...this.groups].findLast(({ tabs }) => tabs.length > 0);
    const tab = group?.tabs.at(-1);
    return group === undefined || tab === undefined ? null : { url: tab.view.webContents.getURL(), size: group.size };
  }

  /** Lets go of every tab. Settles once the requests that were held back are refused. */
  async close(): Promise<void> {
    for (const group of [...this.groups]) {
      this.release(group, false);
    }
    await Promise.all(this.stopping);
  }

  private release(group: Group, isFresh: boolean): void {
    this.groups.delete(group);
    for (const tab of group.tabs.splice(0)) {
      this.deps.hide(tab.view);
      const { webContents } = tab.view;
      // First what DevTools holds back: it would leave with the tab.
      const stopped = Promise.resolve(tab.control.stopSending()).catch(() => undefined).then(() => {
        if (!webContents.isDestroyed()) {
          webContents.close();
        }
      });
      this.stopping.add(stopped);
      void stopped.finally(() => this.stopping.delete(stopped));
    }
    if (isFresh) {
      void group.session.clearStorageData().catch(() => undefined); // In memory: it goes with the application anyway.
    }
    this.deps.changed();
  }

  private addTo(group: Group): Tab {
    // No preload: a page has no bridge to us.
    const preferences = viewPreferences({ preload: "", devTools: false });
    delete preferences.preload;
    const view = new WebContentsView({
      webPreferences: { ...preferences, ...AGENT_VIEW_PREFERENCES, session: group.session, backgroundThrottling: false, focusOnNavigation: false },
    });
    const { webContents } = view;
    const { launch, driver, changed } = this.deps;
    const control = controlTab(
      webContents,
      { isListed: () => false, isAd: () => false },
      () => {
        tab.presses += 1;
      },
      { only: launch.preview },
      driver,
    );
    const tab: Tab = { view, contentsId: webContents.id, control, presses: 0 };
    // Sent before the first address: what loads after has this size from its first script.
    control.resize(group.size).catch(() => undefined); // The first command of the driver tells.
    group.tabs.push(tab);
    this.deps.show(view, group.size);
    webContents.on("did-navigate", changed);
    webContents.on("did-navigate-in-page", changed);
    webContents.on("destroyed", () => {
      const at = group.tabs.indexOf(tab);
      if (at !== -1) {
        group.tabs.splice(at, 1);
        this.deps.hide(view);
        changed();
      }
    });
    webContents.setWindowOpenHandler(({ url }) => {
      this.openPopup(group, tab, url);
      return { action: "deny" };
    });
    return tab;
  }

  private openPopup(group: Group, opener: Tab, url: string): void {
    if (!mayLeave({ url, method: "GET", resourceType: "mainFrame" }, this.deps.launch)) {
      this.deps.refused(url, true);
      return;
    }
    if (opener.presses === 0) {
      this.deps.notify("The page opened a window without a click: it was blocked");
      return;
    }
    opener.presses = 0;
    this.addTo(group).control.load(url).catch(() => undefined); // The agent sees what is on the page.
  }
}
