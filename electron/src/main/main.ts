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
import { describeError, errorCode } from "./fs-util";
import { BridgeHandler, type BridgeReply } from "./bridge-handler";
import { denyPermissions, refuseCertificates, refuseDownloads, type PolicySession } from "./permissions";
import { guardContents } from "./web-contents-policy";
import { registerChipperScheme, serveChipperScheme } from "./protocol";
import { RequestFilter } from "./request-filter";
import { BlocklistStore } from "./stores/blocklist-store";
import { BookmarkStore } from "./stores/bookmark-store";
import { HistoryStore } from "./stores/history-store";
import { HISTORY_URL, TabManager } from "./tab-manager";
import { AppWindow } from "./window";

const log = (message: string): void => {
  process.stderr.write(`[chipper] ${message}\n`);
};

// Every renderer runs in the OS sandbox, whatever a view asks for in its own preferences.
app.enableSandbox();
registerChipperScheme();
refuseCertificates(app);
// Rules for every web contents (no <webview>, no navigation to files or external protocols,
// a still toolbar). Installed before `ready` so the first view is covered. The toolbar is
// known only once the window exists, hence the late lookup.
let toolbarId: number | null = null;
app.on("web-contents-created", (_event, contents) => {
  guardContents(contents, (id) => id === toolbarId);
});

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

/** Brings the existing window forward when the app is launched a second time. */
let focusWindow: (() => void) | null = null;

async function main(): Promise<void> {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on("second-instance", () => {
    focusWindow?.();
  });
  await app.whenReady();
  // Some system resolvers cannot resolve the hosts streaming players use (see shared/dns.ts).
  const dns = secureDnsOptions();
  app.configureHostResolver({ ...dns, secureDnsServers: [...dns.secureDnsServers] });

  const profile = profileDirectory();
  const blocklist = new BlocklistStore(join(profile, "blocklist.txt"));
  const isListed = (url: string): boolean => {
    try {
      return blocklist.isBlocked(new URL(url));
    } catch {
      return false;
    }
  };
  const bookmarks = new BookmarkStore(join(profile, "bookmarks.json"));
  const history = new HistoryStore(join(profile, "history.json"), isListed, (error) => {
    log(`history: the file could not be read or saved (${errorCode(error)})`);
  });
  const ads = new AdEngine(join(profile, "ad-lists.bin"), (error) => {
    log(`ad lists: ${describeError(error)}`);
  });
  // Everything is read before any page can load: until then nothing could be blocked. The
  // history is read after the blocklist (it drops entries the blocklist lists); the ad engine
  // waits for its cache only (a few ms), its download goes on in the background and, until it
  // ends, the engine refuses web requests (it is fail closed while loading).
  await Promise.all([blocklist.load().then(() => history.load()), bookmarks.load(), ads.start()]);
  if (blocklist.lockedReason !== null) {
    log(`blocklist: the file could not be read, edits are refused (${errorCode(blocklist.lockedCause)})`);
  }
  if (bookmarks.lockedReason !== null) {
    log(`bookmarks: the file could not be read, edits are refused (${errorCode(bookmarks.lockedCause)})`);
  }

  denyPermissions(session.defaultSession as unknown as PolicySession);
  await serveChipperScheme(join(__dirname, "..", "..", "ui"));

  const preloadPath = join(__dirname, "..", "preload", "preload.js");
  const appWindow = new AppWindow(preloadPath);
  toolbarId = appWindow.toolbar.webContents.id;
  refuseDownloads(session.defaultSession as unknown as PolicySession, (text) => {
    appWindow.emit({ type: "notice", text });
  });
  focusWindow = () => {
    appWindow.focus();
  };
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
    // A subframe has a parent: only the top frame of the view may speak, and it must also be the
    // view's current main frame (not a frame left over from an earlier page).
    const isMainFrame = frame.parent === null && frame === event.sender.mainFrame;
    const sender = classifySender({ isToolbar, frameUrl: frame.url, isMainFrame });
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
      ads.stop();
      blocklist.dispose();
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
  log(`startup failed (${describeError(error)})`);
  app.exit(1);
});
