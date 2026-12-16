import { app, BrowserWindow, ipcMain, Menu, protocol, session } from 'electron';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { installAdblock } from './adblock';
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
  blocklist.load();
  const bookmarks = new Bookmarks(path.join(app.getPath('userData'), 'bookmarks.json'));

  const ses = session.defaultSession;
  ses.setUserAgent(
    ses
      .getUserAgent()
      .replace(/\s*Electron\/\S+/, '')
      .replace(new RegExp(`\\s*${app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/\\S+`, 'i'), ''),
  );

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  const tabs = new TabManager(win, blocklist);
  tabs.onChange((list) => {
    if (!win.isDestroyed()) win.webContents.send('tabs', list);
  });

  ipcMain.on('tab:new', () => tabs.newTab('about:blank'));
  ipcMain.on('tab:close', (_e, id: number) => tabs.close(id));
  ipcMain.on('tab:activate', (_e, id: number) => tabs.activate(id));
  ipcMain.on('tab:navigate', (_e, id: number, input: string) => tabs.navigate(id, input));
  ipcMain.on('tab:back', (_e, id: number) => tabs.goBack(id));
  ipcMain.on('tab:forward', (_e, id: number) => tabs.goForward(id));
  ipcMain.on('tab:reload', (_e, id: number) => tabs.reload(id));

  // --- Sender validation -------------------------------------------------------------
  // Blocklist IPC: only the top frame of shiper://blocklist. Bookmark IPC: that page or the
  // chrome UI itself (our own window page, file://). Anything else is ignored/rejected.
  const chromeUrl = pathToFileURL(path.join(__dirname, '..', 'renderer', 'index.html')).href;
  const fromBlocklistPage = (e: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    !!e.senderFrame && e.senderFrame === e.sender.mainFrame && isBlocklistOrigin(e.senderFrame.url);
  const fromChrome = (e: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    e.sender === win.webContents && !!e.senderFrame && e.senderFrame === e.sender.mainFrame && e.senderFrame.url === chromeUrl;
  const fromBookmarkClient = (e: IpcMainEvent | IpcMainInvokeEvent): boolean => fromChrome(e) || fromBlocklistPage(e);
  const reject = (): never => {
    throw new Error('Unauthorized IPC sender');
  };
  const pattern = (v: unknown): string => (typeof v === 'string' && v.length <= 2048 ? v : '');

  ipcMain.handle('blocklist:list', (e) => (fromBlocklistPage(e) ? blocklist.list() : reject()));
  ipcMain.handle('blocklist:add', (e, p: unknown) => {
    if (!fromBlocklistPage(e)) return reject();
    blocklist.add(pattern(p));
    return blocklist.list();
  });
  ipcMain.handle('blocklist:remove', (e, p: unknown) => {
    if (!fromBlocklistPage(e)) return reject();
    blocklist.remove(pattern(p));
    return blocklist.list();
  });

  ipcMain.handle('bookmarks:list', (e) => (fromBookmarkClient(e) ? bookmarks.list() : reject()));
  ipcMain.handle('bookmarks:toggle-active', (e) => {
    if (!fromBookmarkClient(e)) return reject();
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
  ipcMain.on('tab:open-blocklist', (e) => {
    if (fromChrome(e)) tabs.newTab(`${INTERNAL_SCHEME}://${BLOCKLIST_HOST}`);
  });

  ipcMain.on('window:toggle-os-fullscreen', () => tabs.toggleOsFullscreen());

  const focusAddress = (): void => {
    win.webContents.focus();
    win.webContents.send('focus-address');
  };

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'Onglets',
        submenu: [
          { label: 'Nouvel onglet', accelerator: 'CmdOrCtrl+T', click: () => tabs.newTab('about:blank') },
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

  tabs.newTab('about:blank');
  focusAddress();

  // Network blocking runs in the background; the custom blocklist is active right away.
  void installAdblock(ses, blocklist);
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
