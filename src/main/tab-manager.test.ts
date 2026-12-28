import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOME_URL, TabManager, type TabManagerDeps } from "./tab-manager";

const views = vi.hoisted((): FakeContents[] => []);
/** What the agent's driver calls when it presses something. */
const agent = vi.hoisted(() => ({ press: (): void => undefined }));

interface FakeContents {
  readonly id: number;
  url: string;
  closed: boolean;
  openWindow: (details: { url: string; disposition: string }) => unknown;
  emit(event: string, ...args: unknown[]): void;
  listenerCount(event: string): number;
}

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  let next = 0;
  class Contents extends EventEmitter {
    readonly id = ++next;
    url = "";
    closed = false;
    openWindow: unknown = null;
    readonly navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    getURL = (): string => this.url;
    getTitle = (): string => "";
    isLoading = (): boolean => false;
    isDestroyed = (): boolean => this.closed;
    loadURL = (url: string): Promise<void> => {
      this.url = url;
      return Promise.resolve();
    };
    close = (): void => {
      this.closed = true;
    };
    focus = (): void => undefined;
    setBackgroundThrottling = (): void => undefined;
    executeJavaScript = (): Promise<void> => Promise.resolve();
    setWindowOpenHandler = (handler: unknown): void => {
      this.openWindow = handler;
    };
  }
  return {
    app: { isPackaged: false },
    WebContentsView: class {
      readonly webContents = new Contents();
      constructor() {
        views.push(this.webContents as unknown as FakeContents);
      }
      setVisible = (): void => undefined;
      setBounds = (): void => undefined;
    },
  };
});

vi.mock("./agent/agent-tab", () => ({
  controlTab: (_contents: unknown, _checks: unknown, pressed: () => void) => ((agent.press = pressed), {
    driver: {},
    inputs: { claims: () => false, isSending: () => false },
    requests: { pendingBetween: () => false },
    load: () => Promise.resolve(),
    hold: () => undefined,
    stopSending: () => null,
    release: () => undefined,
  }),
}));

let notices: string[];
let listed: Set<string>;
let tabs: TabManager;
let visits: string[];
let switches: number;

beforeEach(() => {
  views.length = 0;
  notices = [];
  listed = new Set();
  visits = [];
  switches = 0;
  const isBlocked = (url: URL): boolean => listed.has(url.hostname);
  tabs = new TabManager({
    host: {
      window: { contentView: { addChildView: () => undefined, removeChildView: () => undefined } },
      tabArea: () => ({ x: 0, y: 0, width: 1, height: 1 }),
      isOsFullscreen: () => false,
      applyFullscreen: () => undefined,
    },
    preloadPath: "preload.js",
    blocklist: { isBlocked, isBlockedAddress: (url: string) => URL.canParse(url) && isBlocked(new URL(url)) },
    bookmarks: { onChange: () => undefined, contains: () => false },
    history: { visit: (url: string) => visits.push(url), setTitle: () => undefined },
    switched: () => (switches += 1),
    ads: { shouldBlockPopup: () => false, shouldBlock: () => false },
    notify: (text: string) => notices.push(text),
    changed: () => undefined,
  } as unknown as TabManagerDeps);
});

const view = (index: number): FakeContents => {
  const found = views[index];
  if (found === undefined) {
    throw new Error("no such view");
  }
  return found;
};
const urls = (): string[] => tabs.list().map(({ url }) => url);
const open = (index: number, url: string): unknown => view(index).openWindow({ url, disposition: "foreground-tab" });

describe("a page that asks for a passkey", () => {
  it("is judged by its own tab: whether it is in front, and when the user last did something in it", () => {
    tabs.create();
    tabs.create();
    expect(tabs.passkeyFacts(view(0).id)).toEqual({ isActive: false, lastInputAt: 0 });
    expect(tabs.passkeyFacts(view(1).id)).toEqual({ isActive: true, lastInputAt: 0 });
    expect(tabs.passkeyFacts(-1)).toBeNull();
  });

  it("is not helped by what the agent presses", () => {
    tabs.createAgentTab();
    agent.press();
    expect(tabs.passkeyFacts(view(0).id)?.lastInputAt).toBe(0);
    view(0).emit("input-event", {}, { type: "mouseDown" });
    expect(tabs.passkeyFacts(view(0).id)?.lastInputAt).toBeGreaterThan(0);
  });
});

describe("tabs", () => {
  it("closing the active tab goes back to the one that opened it, else to a neighbour", () => {
    const first = tabs.create();
    const second = tabs.create();
    const third = tabs.create({ openerId: first });
    tabs.close(third);
    expect(tabs.activeId).toBe(first);
    tabs.close(first);
    expect(tabs.activeId).toBe(second);
  });

  it("closing the last tab leaves a new home page", () => {
    tabs.close(tabs.create({ url: "https://a.test/" }));
    expect(urls()).toEqual([HOME_URL]);
    expect(view(0).closed).toBe(true);
  });

  it("does not load a listed address, and closes the tabs a new listing covers", () => {
    const id = tabs.create({ url: "https://a.test/" });
    tabs.create({ url: "https://b.test/" });
    listed.add("bad.test");
    tabs.navigate(id, "https://bad.test/x");
    expect(notices).toEqual(["Blocked: bad.test"]);
    listed.add("a.test");
    tabs.closeBlockedTabs();
    expect(urls()).toEqual(["https://b.test/"]);
  });

  it("closes a tab whose first page is blocked, and only tells the user about a loaded one", async () => {
    tabs.create({ url: "https://a.test/" });
    tabs.create({ url: "https://b.test/" });
    view(0).emit("did-finish-load");
    tabs.handleBlockedNavigation(1000, "https://ad.test/");
    tabs.handleBlockedNavigation((view(0) as unknown as { id: number }).id, "https://ad.test/");
    tabs.handleBlockedNavigation((view(1) as unknown as { id: number }).id, "https://ad.test/");
    await new Promise((resolve) => setImmediate(resolve));
    expect(notices).toEqual(["Blocked: ad.test"]);
    expect(urls()).toEqual(["https://a.test/"]);
  });

  it("opens a popup only after a click, one per click", () => {
    tabs.create({ url: "https://a.test/" });
    open(0, "https://pop.test/");
    expect(urls()).toEqual(["https://a.test/"]);
    expect(notices).toHaveLength(1);
    view(0).emit("input-event", {}, { type: "mouseDown" });
    open(0, "https://pop.test/");
    open(0, "https://two.test/");
    expect(urls()).toEqual(["https://a.test/", "https://pop.test/"]);
  });

  it("showing one of our pages again reuses its tab", () => {
    tabs.openInternal("chipper://history/");
    tabs.create();
    tabs.openInternal("chipper://history/");
    expect(urls()).toEqual(["chipper://history/", HOME_URL]);
    expect(tabs.activePage()?.url).toBe("chipper://history/");
  });
});

describe("a tab of the agent", () => {
  const EVENTS = ["input-event", "before-mouse-event", "before-input-event"];
  const listeners = (index: number): number[] => EVENTS.map((event) => view(index).listenerCount(event));

  it("is closed when the agent is done with it", () => {
    tabs.create();
    tabs.createAgentTab().release();
    expect(urls()).toEqual([HOME_URL]);
  });

  it("that the user looks at stays, as an ordinary tab with no more listeners than one", () => {
    tabs.create();
    const agent = tabs.createAgentTab();
    tabs.activate(2);
    agent.release();
    expect(tabs.list()).toHaveLength(2);
    expect(listeners(1)).toEqual(listeners(0));
  });
});

describe("the fence of the agent's tabs", () => {
  const away = { url: "https://evil.example/", method: "GET", isMainFrame: true, redirectedFrom: null };

  it("holds the agent's tab, not the user's", () => {
    const agent = tabs.createAgentTab();
    agent.arm(["https://bank.example"], []);
    const mine = tabs.create();
    expect(tabs.allowsNavigation(agent.webContentsId, away)).toBe(false);
    expect(agent.takeStopped()).toEqual({ url: away.url, method: "GET" });
    const contentsId = views[views.length - 1]?.id ?? 0;
    expect(tabs.idOfWebContents(contentsId)).toBe(mine);
    expect(tabs.allowsNavigation(contentsId, away)).toBe(true);
  });

  it("goes when the user drives the tab, until the agent does again", () => {
    const agent = tabs.createAgentTab();
    agent.arm(["https://bank.example"], []);
    tabs.navigate(tabs.idOfWebContents(agent.webContentsId) ?? 0, "https://news.example/");
    expect(tabs.allowsNavigation(agent.webContentsId, away)).toBe(true);
    agent.raise();
    expect(tabs.allowsNavigation(agent.webContentsId, away)).toBe(false);
  });

  it("stays on a tab that is given back, until the user acts in it", () => {
    const agent = tabs.createAgentTab();
    agent.arm(["https://bank.example"], []);
    const contentsId = agent.webContentsId;
    tabs.activate(tabs.idOfWebContents(contentsId) ?? 0);
    agent.release();
    expect(tabs.allowsNavigation(contentsId, away)).toBe(false);
    views[views.length - 1]?.emit("input-event", {}, { type: "mouseDown" });
    expect(tabs.allowsNavigation(contentsId, away)).toBe(true);
  });
});

describe("what the address bar learns and forgets", () => {
  it("does not record the error page of a load that failed, and does record it once it loads", () => {
    tabs.create({ url: "https://down.test/" });
    view(0).emit("did-fail-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://down.test/", true);
    view(0).emit("did-finish-load");
    expect(visits).toEqual([]);
    view(0).emit("did-start-navigation", {}, "https://down.test/", false, true);
    view(0).emit("did-finish-load");
    expect(visits).toEqual(["https://down.test/"]);
  });

  it("tells when another tab comes to the front", () => {
    const first = tabs.create();
    tabs.create();
    const before = switches;
    tabs.activate(first);
    expect(switches).toBe(before + 1);
  });
});

describe("the tabs kept over an update", () => {
  it("are the user's, in their order, not the agent's", () => {
    tabs.create({ url: "https://a.example/" });
    tabs.createAgentTab();
    tabs.create({ url: "https://b.example/" });
    expect(tabs.userAddresses()).toEqual(["https://a.example/", "https://b.example/"]);
  });
});
