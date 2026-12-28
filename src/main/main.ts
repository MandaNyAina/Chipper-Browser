/**
 * Chipper Browser's entry point: builds the stores, the request filter, the window and the
 * tabs, wires them to the toolbar, and installs the menu.
 */

import { existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { BrowserWindow, Menu, Notification, app, dialog, ipcMain, safeStorage, session, shell, utilityProcess, type MenuItemConstructorOptions, net } from "electron";
import { settledWithin } from "../shared/deadline";
import { secureDnsOptions } from "../shared/dns";
import { claudeCommand } from "../shared/mcp";
import { parseSource, restorableTabs } from "../shared/update";
import { classifySender } from "../shared/sender";
import { browserUserAgent, openAgentArgument } from "../shared/user-agent";
import { AdEngine } from "./ad-engine";
import { AgentCoordinator } from "./agent/coordinator";
import { AgentHost } from "./agent/host";
import { nudger } from "./agent/nudge";
import { type PanelDeps, panelState } from "./agent/panel-bridge";
import { describeError, errorCode, readCapped, writeAtomic } from "./fs-util";
import { BridgeHandler, type BridgeReply } from "./bridge-handler";
import { linkOpener } from "./link-opener";
import { listModels } from "./model-list";
import { McpServer } from "./mcp/server";
import { sendOpenAgent } from "./open-agent";
import { PhonePasskeys } from "./passkeys";
import { denyPermissions, refuseCertificates, refuseDownloads, type PolicySession } from "./permissions";
import { Quitting } from "./quitting";
import { guardContents } from "./web-contents-policy";
import { registerChipperScheme, serveChipperScheme } from "./protocol";
import { RequestFilter } from "./request-filter";
import { Suggestions } from "./suggestions";
import { installerFor } from "./update-installer";
import { Updater } from "./updater";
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
  guardContents(contents, (id) => id === toolbarId || id === mainWindow?.panelContentsId || id === mainWindow?.suggestContentsId);
});

// Sites serve their players to browsers, not to "Electron": send what a Chrome would. Set on
// the app, not on the session: a session override leaves out-of-process iframes (where video
// players live) with Electron's own user agent.
const openUserAgent = app.userAgentFallback;
app.userAgentFallback = browserUserAgent(openUserAgent);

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
  // Without a keyring, Linux "encrypts" with a password written in Chromium's source: no key is kept then.
  isAvailable: async () => (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text") && (await safeStorage.isAsyncEncryptionAvailable()),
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
    process.platform === "darwin" ? { role: "appMenu" } : { label: "Chipper", submenu: [{ role: "about" }, { role: "quit" }] },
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

/** The user's tabs, kept over the restart of an update only. */
const MAX_TABS_BYTES = 1024 * 1024;

/** The updates of this copy of the app, or `null`: a development build has none, nor one packaged without a source. */
async function createUpdater(profile: string, appWindow: AppWindow, tabs: TabManager): Promise<Updater | null> {
  if (!app.isPackaged) {
    return null;
  }
  const text = await readCapped(join(__dirname, "..", "..", "package.json"), 64 * 1024);
  const source = text === null ? null : parseSource((JSON.parse(text) as { update?: unknown }).update);
  const installer = installerFor({ platform: process.platform, execPath: process.execPath, env: process.env, pid: process.pid, relaunch: () => { app.relaunch(); } });
  if (source === null || installer === null) {
    return null;
  }
  return new Updater({
    source,
    installer,
    version: app.getVersion(),
    target: `${process.platform}-${process.arch}`,
    dir: join(profile, "update"),
    fetch: (url, init) => net.fetch(url, init),
    changed: (view) => {
      appWindow.emit({ type: "update.changed", ...view });
    },
    notify: (notice) => {
      appWindow.emit({ type: "notice", text: notice });
    },
    beforeQuit: () => writeAtomic(join(profile, "update-tabs.json"), JSON.stringify(restorableTabs(tabs.userAddresses()))),
    quit: () => {
      app.quit();
    },
    log,
  });
}

/** Opens the tabs an update closed, or a new one. */
async function openFirstTabs(profile: string, tabs: TabManager, ads: AdEngine): Promise<void> {
  const path = join(profile, "update-tabs.json");
  let addresses: string[] = [];
  try {
    const text = await readCapped(path, MAX_TABS_BYTES);
    if (text !== null) {
      // Removed first: a page that makes the browser fail must not come back at every start.
      await unlink(path);
      addresses = restorableTabs(JSON.parse(text));
    }
  } catch (error) {
    log(`update: the tabs could not be opened again (${errorCode(error)})`);
  }
  if (addresses.length === 0) {
    tabs.create();
    return;
  }
  // Without lists in its cache the ad engine refuses every page for a few seconds, and a tab whose
  // first page is refused closes. Not awaited: the browser can be used, and quit, meanwhile.
  void ads.ready.then(() => {
    for (const url of addresses) {
      tabs.create({ url });
    }
  });
}

/**
 * The program that talks to a phone for a passkey, or `null`: it is made for macOS only. A development
 * build uses the one built in `passkey-helper/`, or the end-to-end check's.
 */
function passkeyHelper(): string | null {
  if (process.platform !== "darwin") {
    return null;
  }
  const path = app.isPackaged ? join(process.resourcesPath, "chipper-passkey") : (process.env.CHIPPER_PASSKEY_HELPER ?? join(__dirname, "..", "..", "passkey-helper", "target", "release", "chipper-passkey"));
  return existsSync(path) ? path : null;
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
  const bookmarks = new BookmarkStore(join(profile, "bookmarks.json"));
  const history = new HistoryStore(join(profile, "history.json"), (url) => blocklist.isBlockedAddress(url), (error) => {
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
  let suggestions: Suggestions | null = null;
  let passkeys: PhonePasskeys | null = null;
  const helper = passkeyHelper();
  const tabs = new TabManager({
    switched: () => {
      passkeys?.cancel();
      suggestions?.close();
    },
    host: appWindow,
    preloadPath,
    preloadArguments: [openAgentArgument(openUserAgent), ...(helper === null ? [] : ["--chipper-passkeys"])],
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
  openLink = linkOpener({
    ask: async (message, detail) => {
      const { response } = await dialog.showMessageBox(appWindow.window, { type: "warning", message, detail, buttons: ["Cancel", "Open"], defaultId: 0, cancelId: 0 });
      return response === 1;
    },
    open: (url) => {
      tabs.create({ url });
    },
    notify: (text) => {
      appWindow.emit({ type: "notice", text });
    },
    failed: (error) => {
      log(`agent: a link could not be asked about (${describeError(error)})`);
    },
  });

  const host = new AgentHost({ fork: (path, args, options) => utilityProcess.fork(path, args, options), isPackaged: app.isPackaged, env: process.env });
  // Coalesced: a run changes its state many times in a row, and the conversation can be large.
  let agentChanged = false;
  const nudge = nudger({
    isFocused: () => BrowserWindow.getFocusedWindow() !== null,
    call: () => {
      // No text of the request: a notification is kept by the system and shown on a locked screen.
      const note = Notification.isSupported() ? new Notification({ title: "Chipper is waiting for you", body: "Answer in the Agent panel." }) : null;
      note?.show();
      const bounce = app.dock?.bounce("critical");
      return () => {
        note?.close();
        if (bounce !== undefined) {
          app.dock?.cancelBounce(bounce);
        }
      };
    },
  });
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
      const { approval, question, running, paused } = coordinator.state();
      nudge(approval?.id ?? question?.id ?? (paused ? "paused" : null));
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
    profileDir: profile,
    attention: () => {
      if (!appWindow.isPanelOpen) {
        appWindow.setPanel(true);
        tellAgentState();
      }
    },
  });
  const agentCoordinator = coordinator;
  // A folder of the profile: only this macOS user can reach what is in it.
  const mcp = new McpServer({
    dir: join(profile, "mcp"),
    version: app.getVersion(),
    skillsDir: join(__dirname, "..", "..", "skills"),
    session: () => agentCoordinator.openExternal(),
    asksInProgram: () => agentSettings.view().mcpAsk,
    log,
  });
  const applyMcp = (): Promise<void> => {
    const { mcp: isOn, lockedReason } = agentSettings.view();
    return mcp.set(isOn && lockedReason === null);
  };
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
    listModels: (source, secrets) => listModels((url, init) => net.fetch(url, init), source, secrets),
    mcp: { command: claudeCommand(mcp.socketPath), problem: () => mcp.problem, apply: applyMcp },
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
    suggestions?.close(); // The field may have moved.
    tabs.relayout();
  });
  new RequestFilter(
    blocklist,
    ads,
    (id, url) => {
      tabs.handleBlockedNavigation(id, url);
    },
    (id, attempt) => tabs.allowsNavigation(id, attempt),
  ).attach(session.defaultSession);
  sendOpenAgent(session.defaultSession, openUserAgent);

  suggestions = new Suggestions({
    history,
    bookmarks,
    isBlocked: (url) => blocklist.isBlockedAddress(url),
    view: appWindow.suggestView,
    windowWidth: () => appWindow.window.getContentBounds().width,
    load: (url) => {
      const id = tabs.activeId;
      if (id !== null) {
        tabs.loadTrusted(id, url);
      }
    },
    picked: () => {
      appWindow.emit({ type: "suggest.picked" });
    },
    now: Date.now,
  });
  const updater = await createUpdater(profile, appWindow, tabs).catch((error: unknown) => {
    log(`update: not available (${errorCode(error)})`);
    return null;
  });
  const handler = new BridgeHandler({ suggestions, tabs, bookmarks, history, blocklist, ads, appWindow, agent, log, installUpdate: () => void updater?.install() });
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
    const isSuggest = event.sender.id === appWindow.suggestContentsId;
    const sender = classifySender({ isToolbar, isPanel, isSuggest, frameUrl: frame.url, isMainFrame });
    const isTab = !isToolbar && !isPanel && !isSuggest;
    const tabId = isTab ? tabs.idOfWebContents(event.sender.id) : null;
    if (sender === null || (isTab && tabId === null)) {
      return reject;
    }
    return handler.handle(sender, tabId, raw);
  });

  const phone = new PhonePasskeys({ helper, window: appWindow.window, tabFacts: (id) => tabs.passkeyFacts(id) });
  passkeys = phone;
  ipcMain.handle("chipper:passkey", (event, raw: unknown) => phone.ask(event.sender, event.senderFrame, raw));
  ipcMain.on("chipper:passkey-abort", (event, id: unknown) => {
    phone.abort(event.sender.id, id);
  });

  installMenu(tabs, appWindow, () => {
    setPanel(!appWindow.isPanelOpen);
  });
  await openFirstTabs(profile, tabs, ads);
  updater?.start();
  await applyMcp();

  const quitting = new Quitting(
    () => {
      phone.cancel();
      ads.stop();
      blocklist.dispose();
      // No new call while the browser goes away.
      const served = mcp.set(false);
      // Before the tabs of the agent are given up: this one has a limit of its own.
      const requests = tabs.stopSending();
      // Stopped first, so that what the task did is saved, then the process goes.
      coordinator.stop();
      coordinator.disconnectExternal();
      host.stop();
      return Promise.allSettled([settledWithin(history.flush(), QUIT_MS), settledWithin(served, QUIT_MS), requests, settledWithin(coordinator.flush(), QUIT_MS)]);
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
  // The last thing: everything is saved, and nothing of the app is read again.
  app.on("will-quit", () => {
    updater?.finish();
  });
  app.on("window-all-closed", () => {
    app.quit();
  });
}

main().catch((error: unknown) => {
  log(`startup failed (${describeError(error)})`);
  app.exit(1);
});
