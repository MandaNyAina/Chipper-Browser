import { app, BrowserWindow, ipcMain, Menu, session } from 'electron';
import * as path from 'path';
import { installAdblock } from './adblock';
import { Blocklist } from './blocklist';
import { TabManager } from './tabs';

async function createWindow(): Promise<void> {
  const blocklist = new Blocklist(path.join(app.getPath('userData'), 'blocklist.txt'));
  blocklist.load();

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
