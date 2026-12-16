import { contextBridge, ipcRenderer } from 'electron';

// Attached only to tabs opened on shiper://blocklist. Even so, expose nothing unless the
// document actually is that page (the tab may navigate away); main re-checks the sender too.
if (location.protocol === 'shiper:' && location.hostname === 'blocklist') {
  contextBridge.exposeInMainWorld('shiperBlocklist', {
    list: (): Promise<string[]> => ipcRenderer.invoke('blocklist:list'),
    add: (p: string): Promise<string[]> => ipcRenderer.invoke('blocklist:add', p),
    remove: (p: string): Promise<string[]> => ipcRenderer.invoke('blocklist:remove', p),
  });
}
