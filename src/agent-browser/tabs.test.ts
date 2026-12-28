/** The tabs and the window of Chipper Agent Browser, with a stand-in for Electron. */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PreviewTabs } from "./tabs";
import { PreviewWindow } from "./window";

interface Contents {
  readonly id: number;
  closed: boolean;
  openWindow: (details: { url: string }) => unknown;
  emit(event: string, ...args: unknown[]): boolean;
}
interface View {
  readonly options: { webPreferences: Record<string, unknown> };
  readonly webContents: Contents;
}

type Filter = (details: { url: string; method: string; resourceType: string }, respond: (answer: { cancel: boolean }) => void) => void;
interface FakeSession {
  proxy: unknown;
  filter: Filter;
}

const made = vi.hoisted(() => ({
  views: [] as View[],
  sessions: [] as FakeSession[],
  controls: [] as { pressed: () => void; reach: unknown; loaded: string[]; sizes: unknown[] }[],
  windows: [] as { children: View[]; focused: boolean; emit(event: string, ...args: unknown[]): boolean }[],
  bridge: null as null | ((event: object, raw: unknown) => unknown),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  let next = 0;
  class FakeContents extends EventEmitter {
    readonly id = ++next;
    closed = false;
    openWindow: unknown = null;
    readonly mainFrame = { url: "chipper://agent-window/agent-window.html" };
    getURL = (): string => "";
    loadURL = (): Promise<void> => Promise.resolve();
    executeJavaScript = (): Promise<void> => Promise.resolve();
    isDestroyed = (): boolean => this.closed;
    focus = (): void => undefined;
    close = (): void => {
      this.closed = true;
    };
    setWindowOpenHandler = (handler: unknown): void => {
      this.openWindow = handler;
    };
  }
  return {
    WebContentsView: class {
      readonly webContents = new FakeContents();
      constructor(readonly options: unknown) {
        made.views.push(this as unknown as View);
      }
      setBounds = (): void => undefined;
      setBackgroundColor = (): void => undefined;
    },
    BaseWindow: class extends EventEmitter {
      readonly children: View[] = [];
      focused = false;
      constructor() {
        super();
        made.windows.push(this);
      }
      readonly contentView = {
        children: this.children,
        addChildView: (view: View, at = this.children.length): void => {
          const from = this.children.indexOf(view);
          if (from !== -1) {
            this.children.splice(from, 1);
          }
          this.children.splice(at, 0, view);
        },
        removeChildView: (view: View): void => {
          this.children.splice(this.children.indexOf(view), 1);
        },
      };
      getContentBounds = (): object => ({ width: 1000, height: 800 });
      getBounds = (): object => ({ x: 0, y: 0, width: 1000, height: 800 });
      setContentSize = (): void => undefined;
      showInactive = (): void => undefined;
      show = (): void => {
        this.focused = true;
      };
    },
    screen: { getDisplayMatching: () => ({ workAreaSize: { width: 1512, height: 900 } }) },
    ipcMain: {
      handle: (_channel: string, handler: (event: object, raw: unknown) => unknown): void => {
        made.bridge = handler;
      },
    },
    session: {
      fromPartition: () => {
        const session = {
          proxy: null as unknown,
          filter: null as unknown,
          on: () => undefined,
          setPermissionRequestHandler: () => undefined,
          setPermissionCheckHandler: () => undefined,
          setDevicePermissionHandler: () => undefined,
          setDisplayMediaRequestHandler: () => undefined,
          clearStorageData: () => Promise.resolve(),
          setProxy: (proxy: unknown) => {
            session.proxy = proxy;
            return Promise.resolve();
          },
          webRequest: {
            onBeforeRequest: (filter: unknown) => {
              session.filter = filter;
            },
          },
        };
        made.sessions.push(session as unknown as FakeSession);
        return session;
      },
    },
  };
});

vi.mock("../main/agent/agent-tab", () => ({
  controlTab: (_contents: unknown, _filters: unknown, pressed: () => void, reach: unknown) => {
    const control = { pressed, reach, loaded: [] as string[], sizes: [] as unknown[] };
    made.controls.push(control);
    return {
      driver: {},
      requests: { pendingBetween: () => false },
      hold: () => undefined,
      stopSending: () => null,
      resize: (size: unknown) => {
        control.sizes.push(size);
        return Promise.resolve();
      },
      load: (url: string) => {
        control.loaded.push(url);
        return Promise.resolve();
      },
    };
  },
}));

const launch = { title: "t", profile: "/p", preview: "http://127.0.0.1:4173", resources: [], exports: "/e" };
const size = { width: 390, height: 844 };

beforeEach(() => {
  made.views.length = made.sessions.length = made.controls.length = made.windows.length = 0;
});

describe("PreviewTabs", () => {
  function setUp() {
    const [show, hide, refused, notify] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    return { tabs: new PreviewTabs({ launch, driver: {}, show, hide, refused, notify, changed: vi.fn() }), show, hide, refused, notify };
  }

  it("keeps a page in the sandbox, without a bridge, on the preview alone", () => {
    setUp().tabs.open(size, false);
    expect(made.views[0]?.options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false });
    expect(made.views[0]?.options.webPreferences).not.toHaveProperty("preload");
    expect(made.controls[0]).toMatchObject({ reach: { only: launch.preview }, sizes: [size] });
  });

  it("closes the network of every session it makes", async () => {
    const { tabs, refused } = setUp();
    tabs.open(size, true);
    expect(made.sessions).toHaveLength(2);
    for (const { proxy, filter } of made.sessions) {
      expect(proxy).toMatchObject({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:1" });
      const answer = (url: string): Promise<{ cancel: boolean }> =>
        new Promise((resolve) => {
          filter({ url, method: "GET", resourceType: "image" }, resolve);
        });
      expect(await answer(`${launch.preview}/a.png`)).toEqual({ cancel: false });
      expect(await answer("http://127.0.0.1:9/a.png")).toEqual({ cancel: true });
    }
    expect(refused).toHaveBeenCalledTimes(2);
  });

  it("runs each test in a session of its own, and works in one that stays", () => {
    const { tabs } = setUp();
    tabs.open(size, false);
    tabs.open(size, false);
    expect(made.sessions).toHaveLength(1);
    tabs.open(size, true);
    tabs.open(size, true);
    expect(made.sessions).toHaveLength(3);
  });

  it("opens a popup of the preview after a press, and no other", () => {
    const { tabs, refused, notify } = setUp();
    const tab = tabs.open(size, false);
    const open = (url: string): unknown => made.views[0]?.webContents.openWindow({ url });
    expect(open(`${launch.preview}/a`)).toEqual({ action: "deny" });
    expect(notify).toHaveBeenCalledOnce();
    made.controls[0]?.pressed();
    open("https://example.com/");
    expect(refused).toHaveBeenCalledExactlyOnceWith("https://example.com/", true);
    open(`${launch.preview}/a`);
    open(`${launch.preview}/b`);
    expect(made.views).toHaveLength(2);
    expect(made.controls[1]?.loaded).toEqual([`${launch.preview}/a`]);
    expect(tab.webContentsId).toBe(made.views[1]?.webContents.id);
  });

  it("resizes the tab of the agent, not that of a test", async () => {
    const { tabs } = setUp();
    tabs.open(size, false);
    tabs.open(size, true);
    await tabs.resize({ width: 1440, height: 900 });
    expect(made.controls.map(({ sizes }) => sizes.length)).toEqual([2, 1]);
  });

  it("lets go of all its pages", async () => {
    const { tabs, hide } = setUp();
    const tab = tabs.open(size, false);
    tabs.open(size, true);
    await tabs.close();
    expect(made.views.every(({ webContents }) => webContents.closed)).toBe(true);
    expect(hide).toHaveBeenCalledTimes(2);
    expect(tab.closed()).toBe(true);
  });
});

describe("PreviewWindow", () => {
  function setUp() {
    const stopped = vi.fn();
    const window = new PreviewWindow("Agent · t", stopped);
    const [cover] = made.views;
    const sender = cover?.webContents as unknown as { id: number; mainFrame: { url: string } };
    return { window, stopped, cover, sender };
  }

  it("keeps its own view over every page, so that no click of the user reaches one", () => {
    const { window, cover } = setUp();
    const page = (): object => ({ setBounds: () => undefined });
    const pages = [page(), page()] as unknown as Parameters<PreviewWindow["show"]>[0][];
    for (const one of pages) {
      window.show(one, size);
    }
    const [first] = pages;
    if (first !== undefined) {
      window.show(first, size);
    }
    expect(made.windows[0]?.children.at(-1)).toBe(cover);
    expect(made.windows[0]?.children.at(-2)).toBe(first);
    expect(made.windows[0]?.children).toHaveLength(3);
    expect(made.windows[0]?.focused).toBe(false);
  });

  it("only takes Stop, and only from its own page", () => {
    const { stopped, sender } = setUp();
    const say = (event: object, raw: unknown): unknown => made.bridge?.(event, raw);
    const refused = { ok: false, message: "not allowed" };
    expect(say({ sender, senderFrame: sender.mainFrame }, '{"op":"other"}')).toEqual(refused);
    expect(say({ sender: { ...sender, id: 99 }, senderFrame: sender.mainFrame }, '{"op":"stop"}')).toEqual(refused);
    expect(say({ sender, senderFrame: { url: sender.mainFrame.url } }, '{"op":"stop"}')).toEqual(refused);
    expect(say({ sender, senderFrame: null }, '{"op":"stop"}')).toEqual(refused);
    expect(stopped).not.toHaveBeenCalled();
    expect(say({ sender, senderFrame: sender.mainFrame }, '{"op":"stop"}')).toEqual({ ok: true, value: "" });
    expect(stopped).toHaveBeenCalledOnce();
  });

  it("closing it is Stop", () => {
    const { stopped } = setUp();
    const event = { preventDefault: vi.fn() };
    made.windows[0]?.emit("close", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledOnce();
  });
});
