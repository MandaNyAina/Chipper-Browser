/**
 * Chipper Browser's entry point: builds the stores, the request filter, the window and the
 * tabs, wires them to the toolbar, and installs the menu.
 */

import { join } from "node:path";
import { Menu, app, ipcMain, session, type MenuItemConstructorOptions } from "electron";
import { secureDnsOptions } from "../shared/dns";
import { classifySender } from "../shared/sender";
import { browserUserAgent } from "../shared/user-agent";
import { AdEngine } from "./ad-engine";
import { BridgeHandler, type BridgeReply } from "./bridge-handler";
import { registerChipperScheme, serveChipperScheme } from "./protocol";
import { RequestFilter } from "./request-filter";
import { BlocklistStore } from "./stores/blocklist-store";
import { BookmarkStore } from "./stores/bookmark-store";
import { HistoryStore } from "./stores/history-store";
import { HISTORY_URL, TabManager } from "./tab-manager";
import { AppWindow } from "./window";

/** What a page may be allowed to ask for. Camera, microphone and screen capture never are. */
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["fullscreen", "clipboard-sanitized-write"]);

const log = (message: string): void => {
  process.stderr.write(`[chipper] ${message}\n`);
};

registerChipperScheme();

// Sites serve their players to browsers, not to "Electron": send what a Chrome would. Set on
// the app, not on the session: a session override leaves out-of-process iframes (where video
// players live) with Electron's own user agent.
app.userAgentFallback = browserUserAgent(app.userAgentFallback);

// Debug builds only: lets the end-to-end checks drive the browser over the DevTools protocol.
if (!app.isPackaged && process.env.CHIPPER_DEBUG_PORT !== undefined) {
  app.commandLine.appendSwitch("remote-debugging-port", process.env.CHIPPER_DEBUG_PORT);
  app.commandLine.appendSwitch("remote-allow-origins", "*");
}

app.setName("Chipper Browser");

/**
 * Where everything the browser keeps lives: our files and Chromium's own (cookies, caches).
 * It has a folder of its own: the Rust build keeps its profile in "Chipper Browser", and two
 * different Chromium builds must never share one. Debug builds can point it elsewhere so a
 * test run leaves nothing in the real profile.
 */
function profileDirectory(): string {
  const override = process.env.CHIPPER_PROFILE_DIR;
  return !app.isPackaged && override !== undefined ? override : join(app.getPath("appData"), "Chipper Browser Electron");
}

app.setPath("userData", profileDirectory());

function denyPermissions(): void {
  const { defaultSession } = session;
  defaultSession.setPermissionRequestHandler((_contents, permission, respond) => {
    respond(ALLOWED_PERMISSIONS.has(permission));
  });
  defaultSession.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission));
  defaultSession.setDevicePermissionHandler(() => false);
}

function installMenu(tabs: TabManager, appWindow: AppWindow): void {
  const withActive = (action: (id: number) => void) => (): void => {
    const id = tabs.activeId;
    if (id !== null) {
      action(id);
    }
  };
  const template: MenuItemConstructorOptions[] = [
    { role: "appMenu" },
    {
      label: "File",
      submenu: [
        { label: "New Tab", accelerator: "CmdOrCtrl+T", click: () => tabs.create() },
        { label: "Close Tab", accelerator: "CmdOrCtrl+W", click: withActive((id) => { tabs.close(id); }) },
        { label: "Open Location", accelerator: "CmdOrCtrl+L", click: () => { appWindow.focusAddress(); } },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: withActive((id) => { tabs.reload(id); }) },
        { label: "Back", accelerator: "CmdOrCtrl+[", click: withActive((id) => { tabs.back(id); }) },
        { label: "Forward", accelerator: "CmdOrCtrl+]", click: withActive((id) => { tabs.forward(id); }) },
        { label: "History", accelerator: "CmdOrCtrl+Y", click: () => { tabs.openInternal(HISTORY_URL); } },
        { label: "Toggle Full Screen", accelerator: "Ctrl+CmdOrCtrl+F", click: () => { appWindow.toggleFullscreen(); } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function main(): Promise<void> {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  await app.whenReady();
  // Some system resolvers cannot resolve the hosts streaming players use (see shared/dns.ts).
  const dns = secureDnsOptions();
  app.configureHostResolver({ ...dns, secureDnsServers: [...dns.secureDnsServers] });

  const profile = profileDirectory();
  const blocklist = new BlocklistStore(join(profile, "blocklist.txt"));
  // The blocklist is read before any page can load: until it is, nothing could be blocked.
  await blocklist.load();
  const isListed = (url: string): boolean => {
    try {
      return blocklist.isBlocked(new URL(url));
    } catch {
      return false;
    }
  };
  const bookmarks = new BookmarkStore(join(profile, "bookmarks.json"));
  const history = new HistoryStore(join(profile, "history.json"), isListed, () => {
    log("history: the file could not be read or saved");
  });
  await Promise.all([bookmarks.load().catch(() => { log("bookmarks: the file could not be read"); }), history.load()]);

  const ads = new AdEngine(join(profile, "ad-lists.bin"), () => {
    log("ad lists: could not be loaded or matched");
  });
  void ads.start();

  denyPermissions();
  await serveChipperScheme(join(__dirname, "..", "..", "ui"));

  const preloadPath = join(__dirname, "..", "preload", "preload.js");
  const appWindow = new AppWindow(preloadPath);
  const tabs = new TabManager({
    host: appWindow,
    preloadPath,
    blocklist,
    bookmarks,
    history,
    ads,
    notify: (text) => {
      appWindow.emit({ type: "notice", text });
    },
    changed: (list) => {
      appWindow.emit({ type: "tabs.changed", tabs: list });
    },
  });
  appWindow.onLayoutChange(() => {
    tabs.relayout();
  });
  new RequestFilter(blocklist, ads, (id, url) => {
    tabs.handleBlockedNavigation(id, url);
  }).attach(session.defaultSession);

  const handler = new BridgeHandler({ tabs, bookmarks, history, blocklist, ads, appWindow, log });
  ipcMain.handle("chipper:bridge", (event, raw: unknown): Promise<BridgeReply> => {
    const frame = event.senderFrame;
    const reject = Promise.resolve<BridgeReply>({ ok: false, message: "not allowed" });
    if (typeof raw !== "string" || frame === null) {
      return reject;
    }
    const isToolbar = event.sender.id === appWindow.toolbar.webContents.id;
    const sender = classifySender({ isToolbar, frameUrl: frame.url, isMainFrame: frame === event.sender.mainFrame });
    const tabId = isToolbar ? null : tabs.idOfWebContents(event.sender.id);
    if (sender === null || (!isToolbar && tabId === null)) {
      return reject;
    }
    return handler.handle(sender, tabId, raw);
  });

  installMenu(tabs, appWindow);
  tabs.create();

  let flushed = false;
  app.on("before-quit", (event) => {
    if (!flushed) {
      event.preventDefault();
      void history.flush().finally(() => {
        flushed = true;
        app.quit();
      });
    }
  });
  app.on("window-all-closed", () => {
    app.quit();
  });
}

main().catch((error: unknown) => {
  log(`startup failed (${error instanceof Error ? error.name : "unknown"})`);
  app.exit(1);
});
