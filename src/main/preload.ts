import { contextBridge, ipcRenderer } from 'electron';

export interface TabInfo {
  id: number;
  title: string;
  url: string;
  active: boolean;
}

contextBridge.exposeInMainWorld('shiper', {
  newTab: () => ipcRenderer.send('tab:new'),
  closeTab: (id: number) => ipcRenderer.send('tab:close', id),
  activateTab: (id: number) => ipcRenderer.send('tab:activate', id),
  navigate: (id: number, input: string) => ipcRenderer.send('tab:navigate', id, input),
  goBack: (id: number) => ipcRenderer.send('tab:back', id),
  goForward: (id: number) => ipcRenderer.send('tab:forward', id),
  reload: (id: number) => ipcRenderer.send('tab:reload', id),
  openBlocklist: () => ipcRenderer.send('tab:open-blocklist'),
  listBookmarks: (): Promise<Array<{ title: string; url: string }>> => ipcRenderer.invoke('bookmarks:list'),
  showBookmarksMenu: () => ipcRenderer.send('bookmarks:menu'),
  toggleBookmark: (): Promise<boolean> => ipcRenderer.invoke('bookmarks:toggle-active'),
  toggleOsFullscreen: () => ipcRenderer.send('window:toggle-os-fullscreen'),
  onTabs: (cb: (tabs: TabInfo[]) => void) => {
    ipcRenderer.on('tabs', (_e, tabs: TabInfo[]) => cb(tabs));
  },
  onNotice: (cb: (message: string) => void) => {
    ipcRenderer.on('notice', (_e, message: unknown) => {
      if (typeof message === 'string') cb(message);
    });
  },
  onFocusAddress: (cb: () => void) => {
    ipcRenderer.on('focus-address', () => cb());
  },
});
