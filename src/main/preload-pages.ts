import { contextBridge, ipcRenderer } from 'electron';

interface BlocklistEntry {
  pattern: string;
  enabled: boolean;
}

// Attached only to tabs opened on shiper://blocklist. Even so, expose nothing unless the
// document actually is that page (the tab may navigate away); main re-checks the sender too.
if (location.protocol === 'shiper:' && location.hostname === 'blocklist') {
  contextBridge.exposeInMainWorld('shiperBlocklist', {
    list: (): Promise<BlocklistEntry[]> => ipcRenderer.invoke('blocklist:list'),
    add: (p: string): Promise<BlocklistEntry[]> => ipcRenderer.invoke('blocklist:add', p),
    remove: (p: string): Promise<BlocklistEntry[]> => ipcRenderer.invoke('blocklist:remove', p),
    setEnabled: (p: string, enabled: boolean): Promise<BlocklistEntry[]> =>
      ipcRenderer.invoke('blocklist:set-enabled', p, enabled),
  });
}
