/**
 * Chipper Browser's entry point: builds the stores, the request filter, the window and the
 * tabs, wires them to the toolbar, and installs the menu.
 */

import { join } from "node:path";
import { Menu, app, dialog, ipcMain, safeStorage, session, shell, utilityProcess, type MenuItemConstructorOptions } from "electron";
import { settledWithin } from "../shared/deadline";
import { secureDnsOptions } from "../shared/dns";
import { linkQuestion } from "../shared/link";
import { classifySender } from "../shared/sender";
import { browserUserAgent } from "../shared/user-agent";
import { AdEngine } from "./ad-engine";
import { AgentCoordinator } from "./agent/coordinator";
import { AgentHost } from "./agent/host";
import { type PanelDeps, panelState } from "./agent/panel-bridge";
import { describeError, errorCode } from "./fs-util";
import { BridgeHandler, type BridgeReply } from "./bridge-handler";
import { denyPermissions, refuseCertificates, refuseDownloads, type PolicySession } from "./permissions";
import { Quitting } from "./quitting";
import { guardContents } from "./web-contents-policy";
import { registerChipperScheme, serveChipperScheme } from "./protocol";
import { RequestFilter } from "./request-filter";
import { AgentFiles } from "./stores/agent-files";
import { AgentSettingsStore, type Cipher } from "./stores/agent-settings-store";
import { ApprovalStore } from "./stores/approval-store";
import { BlocklistStore } from "./stores/blocklist-store";
import { BookmarkStore } from "./stores/bookmark-store";
import { HistoryStore } from "./stores/history-store";
import { LibraryStore } from "./stores/library-store";
import { HISTORY_URL, LIBRARY_URL, SETTINGS_URL, TabManager } from "./tab-manager";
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
let mainWindow: AppWindow | null = null;
app.on("web-contents-created", (_event, contents) => {
  // The agent panel is as still as the toolbar.
  guardContents(contents, (id) => id === toolbarId || id === mainWindow?.panelContentsId);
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

/** How long quitting waits for the history, and for an action of the agent: opening a page alone may take 30 s. */
const QUIT_MS = 3000;

/**
 * Where everything the browser keeps lives: our files and Chromium's own (cookies, caches).
 * It has a folder of its own: the Rust build keeps its profile in "Chipper Browser", and two
 * different Chromium builds must never share one. Debug builds can point it elsewhere so a
 * test run leaves nothing in the real profile.
 */
function profileDirectory(): string {
  const override = process.env.CHIPPER_PROFILE_DIR;
  return !app.isPackaged && override !== undefined ? override : join(app.getPath("appData"), "Chipper");
}

app.setPath("userData", profileDirectory());
// A test run with its own profile must not read or add anything in the user's keychain.
if (!app.isPackaged && process.env.CHIPPER_PROFILE_DIR !== undefined) {
  app.commandLine.appendSwitch("use-mock-keychain");
}

const cipher: Cipher = {
  isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptStringAsync(text),
  decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
};

function installMenu(tabs: TabManager, appWindow: AppWindow, toggleAgent: () => void): void {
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
        { label: "Ask Agent", accelerator: "CmdOrCtrl+Shift+A", click: toggleAgent },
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
  // ends, the engine refuses web requests (it is fail closed while loading). The agent's key stays
  // encrypted: macOS may ask the user for the keychain, and there is no window yet.
  const agentDir = join(profile, "agent");
  const agentSettings = new AgentSettingsStore(agentDir, cipher);
  const approvals = new ApprovalStore(agentDir);
  const agentFiles = new AgentFiles(agentDir);
  const library = new LibraryStore(profile);
  await Promise.all([blocklist.load().then(() => history.load()), bookmarks.load(), ads.start(), agentSettings.load(), approvals.load()]);
  if (agentSettings.view().lockedReason !== null) {
    log("agent: the settings could not be read, the agent is disabled");
  }
  if (approvals.lockedReason !== null) {
    log("agent: the saved approvals could not be read");
  }
  if (blocklist.lockedReason !== null) {
    log(`blocklist: the file could not be read, edits are refused (${errorCode(blocklist.lockedCause)})`);
  }
  if (bookmarks.lockedReason !== null) {
    log(`bookmarks: the file could not be read, edits are refused (${errorCode(bookmarks.lockedCause)})`);
  }

  denyPermissions(session.defaultSession as unknown as PolicySession);
  await serveChipperScheme(join(__dirname, "..", "..", "ui"));

  const preloadPath = join(__dirname, "..", "preload", "preload.js");
  let openLink: (url: string) => void = () => undefined;
  const appWindow = new AppWindow(preloadPath, (url) => {
    openLink(url);
  });
  mainWindow = appWindow;
  toolbarId = appWindow.toolbar.webContents.id;
  refuseDownloads(session.defaultSession as unknown as PolicySession, (text) => {
    appWindow.emit({ type: "notice", text });
  });
  focusWindow = () => {
    appWindow.focus();
  };
  let coordinator: AgentCoordinator | null = null;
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
    userActed: (id) => {
      coordinator?.userActed(id);
    },
  });
  // Asked here, not in the panel page: nothing the page shows can stand in for the answer.
  let asking = false;
  openLink = (url) => {
    const question = linkQuestion(url);
    if (question === null) {
      appWindow.emit({ type: "notice", text: "This link cannot be opened." });
      return;
    }
    if (asking) {
      return;
    }
    asking = true;
    const { address, message, detail } = question;
    void dialog
      .showMessageBox(appWindow.window, { type: "warning", message, detail, buttons: ["Cancel", "Open"], defaultId: 0, cancelId: 0 })
      .then(({ response }) => {
        if (response === 1) {
          tabs.create({ url: address });
        }
      })
      .catch((error: unknown) => {
        log(`agent: a link could not be asked about (${describeError(error)})`);
      })
      .finally(() => {
        asking = false;
      });
  };

  const host = new AgentHost({ fork: (path, args, options) => utilityProcess.fork(path, args, options), isPackaged: app.isPackaged, env: process.env });
  // Coalesced: a run changes its state many times in a row, and the conversation can be large.
  let agentChanged = false;
  const tellAgentState = (): void => {
    if (agentChanged) {
      return;
    }
    agentChanged = true;
    setImmediate(() => {
      agentChanged = false;
      if (coordinator === null) {
        return;
      }
      const { approval, question, running } = coordinator.state();
      appWindow.emit({ type: "agent.changed", open: appWindow.isPanelOpen, running, waiting: approval !== null || question !== null });
      appWindow.emitToPanel({ type: "agent.state", ...(panelState(agent) as object) });
    });
  };
  // Unpackaged only: lets the end-to-end scenarios use pages served on this computer.
  const allowLoopback = !app.isPackaged && process.env.CHIPPER_AGENT_ALLOW_LOOPBACK === "1";
  coordinator = new AgentCoordinator({
    link: () => host.link(),
    openTab: () => tabs.createAgentTab(allowLoopback),
    settings: agentSettings,
    approvals,
    files: agentFiles,
    library,
    skillsDir: join(__dirname, "..", "..", "skills"),
    allowLoopback,
    changed: tellAgentState,
  });
  const setPanel = (open: boolean): void => {
    appWindow.setPanel(open);
    tellAgentState();
  };
  const agent: PanelDeps = {
    coordinator,
    settings: agentSettings,
    approvals,
    files: agentFiles,
    library,
    setPanel,
    changed: tellAgentState,
    openSettings: () => {
      tabs.openInternal(SETTINGS_URL);
    },
    openLibrary: () => {
      tabs.openInternal(LIBRARY_URL);
    },
    reveal: (path) => {
      shell.showItemInFolder(path);
    },
  };
  appWindow.onLayoutChange(() => {
    tabs.relayout();
  });
  new RequestFilter(blocklist, ads, (id, url) => {
    tabs.handleBlockedNavigation(id, url);
  }).attach(session.defaultSession);

  const handler = new BridgeHandler({ tabs, bookmarks, history, blocklist, ads, appWindow, agent, log });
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
    const isPanel = event.sender.id === appWindow.panelContentsId;
    const sender = classifySender({ isToolbar, isPanel, frameUrl: frame.url, isMainFrame });
    const isTab = !isToolbar && !isPanel;
    const tabId = isTab ? tabs.idOfWebContents(event.sender.id) : null;
    if (sender === null || (isTab && tabId === null)) {
      return reject;
    }
    return handler.handle(sender, tabId, raw);
  });

  installMenu(tabs, appWindow, () => {
    setPanel(!appWindow.isPanelOpen);
  });
  tabs.create();

  const quitting = new Quitting(
    () => {
      ads.stop();
      blocklist.dispose();
      // Before the tabs of the agent are given up: this one has a limit of its own.
      const requests = tabs.stopSending();
      // Stopped first, so that what the task did is saved, then the process goes.
      coordinator.stop();
      host.stop();
      return Promise.allSettled([settledWithin(history.flush(), QUIT_MS), requests, settledWithin(coordinator.flush(), QUIT_MS)]);
    },
    () => {
      app.quit();
    },
  );
  app.on("before-quit", (event) => {
    quitting.onBeforeQuit(event);
  });
  appWindow.window.on("close", (event) => {
    quitting.onWindowClose(event);
  });
  app.on("window-all-closed", () => {
    app.quit();
  });
}

main().catch((error: unknown) => {
  log(`startup failed (${describeError(error)})`);
  app.exit(1);
});
