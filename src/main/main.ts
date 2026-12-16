import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { installAdblock } from './adblock';
import { isPermissionAllowed } from './permissions';
import { isToolbarUrl } from './sender';
import { Blocklist } from './blocklist';
import { Bookmarks } from './bookmarks';
import { BLOCKLIST_HOST, INTERNAL_SCHEME, isBlocklistOrigin } from './internal';
import { TabManager } from './tabs';

// Must run before app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: INTERNAL_SCHEME, privileges: { standard: true, secure: true } },
]);

const PAGE_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'blocklist.html', type: 'text/html; charset=utf-8' },
  '/blocklist-page.js': { file: 'blocklist-page.js', type: 'text/javascript; charset=utf-8' },
  '/blocklist.css': { file: 'blocklist.css', type: 'text/css; charset=utf-8' },
};
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'";

function registerShiperProtocol(): void {
  protocol.handle(INTERNAL_SCHEME, (request) => {
    const url = new URL(request.url);
    const entry = url.hostname === BLOCKLIST_HOST ? PAGE_FILES[url.pathname === '' ? '/' : url.pathname] : undefined;
    if (!entry) return new Response('Not found', { status: 404 });
    try {
      const body = fs.readFileSync(path.join(__dirname, '..', 'renderer', entry.file));
      return new Response(body, {
        headers: { 'content-type': entry.type, 'content-security-policy': PAGE_CSP },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

async function createWindow(): Promise<void> {
  registerShiperProtocol();
  const blocklist = new Blocklist(path.join(app.getPath('userData'), 'blocklist.txt'));
  let startupNotice = '';
  try {
    blocklist.load();
    blocklist.watch();
  } catch (e) {
    // Do not leave the user with a windowless app: start with an empty list and say so.
    console.error('[blocklist] could not read blocklist.txt, continuing with an empty list:', e);
    startupNotice = 'Liste de blocage illisible (blocklist.txt) : elle est ignorée.';
  }
  const bookmarks = new Bookmarks(path.join(app.getPath('userData'), 'bookmarks.json'));

  const ses = session.defaultSession;
  ses.setUserAgent(
    ses
      .getUserAgent()
      .replace(/\s*Electron\/\S+/, '')
      .replace(new RegExp(`\\s*${app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/\\S+`, 'i'), ''),
  );

  // Deny every permission request except a short allowlist (see permissions.ts).
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(isPermissionAllowed(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => isPermissionAllowed(permission));
  ses.setDevicePermissionHandler(() => false);

  // Cache or bundled engine load synchronously here; refresh/fetch happen in the background.
  // The custom blocklist is active from the first request either way.
  installAdblock(ses, blocklist);

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const toolbarPath = path.join(__dirname, '..', 'renderer', 'index.html');
  await win.loadFile(toolbarPath);

  // --- Lock down the toolbar page itself ----------------------------------------------
  // It runs with the privileged preload: it must never navigate away (a dropped link or file
  // would otherwise load a web page into it) nor open windows.
  const lockNavigation = (event: Electron.Event, url: string): void => {
    if (!isToolbarUrl(url, toolbarPath)) event.preventDefault();
  };
  win.webContents.on('will-navigate', (event, url) => lockNavigation(event, url));
  win.webContents.on('will-frame-navigate', (event) => lockNavigation(event, event.url));
  win.webContents.on('will-redirect', (event, url) => lockNavigation(event, url));
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const tabs = new TabManager(win, blocklist);
  tabs.onChange((list) => {
    if (!win.isDestroyed()) win.webContents.send('tabs', list);
  });
  const sendNotice = (message: string): void => {
    if (!win.isDestroyed()) win.webContents.send('notice', message);
  };
  tabs.onNotice(sendNotice);

  // --- Sender validation -------------------------------------------------------------
  // Blocklist IPC: only the top frame of shiper://blocklist. Every other channel (tabs,
  // window, bookmarks): only the toolbar's own top frame. Anything else is ignored/rejected.
  const fromBlocklistPage = (e: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    !!e.senderFrame && e.senderFrame === e.sender.mainFrame && isBlocklistOrigin(e.senderFrame.url);
  const fromChrome = (e: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    e.sender === win.webContents &&
    !!e.senderFrame &&
    e.senderFrame === e.sender.mainFrame &&
    isToolbarUrl(e.senderFrame.url, toolbarPath);
  const reject = (): never => {
    throw new Error('Unauthorized IPC sender');
  };
  const pattern = (v: unknown): string => (typeof v === 'string' && v.length <= 2048 ? v : '');
  const tabId = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : -1);
  const onChrome = (channel: string, handler: (...args: unknown[]) => void): void => {
    ipcMain.on(channel, (e, ...args) => {
      if (fromChrome(e)) handler(...args);
    });
  };

  const focusAddress = (): void => {
    win.webContents.focus();
    win.webContents.send('focus-address');
  };
  const newBlankTab = (): void => {
    tabs.newTab('about:blank');
    focusAddress();
  };

  onChrome('tab:new', newBlankTab);
  onChrome('tab:close', (id) => tabs.close(tabId(id)));
  onChrome('tab:activate', (id) => tabs.activate(tabId(id)));
  onChrome('tab:navigate', (id, input) => tabs.navigate(tabId(id), typeof input === 'string' ? input.slice(0, 4096) : ''));
  onChrome('tab:back', (id) => tabs.goBack(tabId(id)));
  onChrome('tab:forward', (id) => tabs.goForward(tabId(id)));
  onChrome('tab:reload', (id) => tabs.reload(tabId(id)));
  onChrome('tab:open-blocklist', () => tabs.newTab(`${INTERNAL_SCHEME}://${BLOCKLIST_HOST}`));
  onChrome('window:toggle-os-fullscreen', () => tabs.toggleOsFullscreen());

  ipcMain.handle('blocklist:list', (e) => (fromBlocklistPage(e) ? blocklist.entries() : reject()));
  ipcMain.handle('blocklist:add', (e, p: unknown) => {
    if (!fromBlocklistPage(e)) return reject();
    blocklist.add(pattern(p));
    return blocklist.entries();
  });
  ipcMain.handle('blocklist:remove', (e, p: unknown) => {
    if (!fromBlocklistPage(e)) return reject();
    blocklist.remove(pattern(p));
    return blocklist.entries();
  });
  ipcMain.handle('blocklist:set-enabled', (e, p: unknown, enabled: unknown) => {
    if (!fromBlocklistPage(e)) return reject();
    if (typeof enabled !== 'boolean') return reject();
    blocklist.setEnabled(pattern(p), enabled);
    return blocklist.entries();
  });

  ipcMain.handle('bookmarks:list', (e) => (fromChrome(e) ? bookmarks.list() : reject()));
  ipcMain.handle('bookmarks:toggle-active', (e) => {
    if (!fromChrome(e)) return reject();
    const active = tabs.snapshot().find((t) => t.active);
    if (!active) return false;
    const exists = bookmarks.list().some((b) => b.url === active.url);
    if (exists) bookmarks.remove(active.url);
    else bookmarks.add(active.title, active.url);
    return bookmarks.list().some((b) => b.url === active.url);
  });
  ipcMain.on('bookmarks:menu', (e) => {
    if (!fromChrome(e)) return;
    const items: Electron.MenuItemConstructorOptions[] = bookmarks.list().map((b) => ({
      label: (b.title || b.url).slice(0, 60),
      toolTip: b.url,
      click: () => tabs.navigate(tabs.activeTabId(), b.url),
    }));
    if (items.length === 0) items.push({ label: 'Aucun favori', enabled: false });
    Menu.buildFromTemplate(items).popup({ window: win });
  });

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'Onglets',
        submenu: [
          { label: 'Nouvel onglet', accelerator: 'CmdOrCtrl+T', click: newBlankTab },
          { label: 'Fermer l\'onglet', accelerator: 'CmdOrCtrl+W', click: () => tabs.close(tabs.activeTabId()) },
          { label: 'Barre d\'adresse', accelerator: 'CmdOrCtrl+L', click: focusAddress },
          { label: 'Recharger', accelerator: 'CmdOrCtrl+R', click: () => tabs.reload(tabs.activeTabId()) },
        ],
      },
      {
        label: 'Affichage',
        submenu: [
          { label: 'Plein écran', accelerator: 'F11', click: () => tabs.toggleOsFullscreen() },
          ...(process.platform === 'darwin'
            ? [{ label: 'Plein écran (macOS)', accelerator: 'Ctrl+Cmd+F', click: () => tabs.toggleOsFullscreen() }]
            : []),
        ],
      },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ]),
  );

  newBlankTab();
  if (startupNotice) sendNotice(startupNotice);
}

app.whenReady().then(createWindow).catch((e) => {
  console.error('[startup] failed:', e);
  dialog.showErrorBox('Shiper Browser ne peut pas démarrer', e instanceof Error ? e.message : String(e));
  app.exit(1);
});
app.on('window-all-closed', () => app.quit());
