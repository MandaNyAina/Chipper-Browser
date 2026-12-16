import { app } from 'electron';
import type { Session } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import fetch from 'cross-fetch';
import { ElectronBlocker } from '@ghostery/adblocker-electron';
import type { Blocklist } from './blocklist';

type Callback = (response: { cancel?: boolean }) => void;

export async function installAdblock(session: Session, blocklist: Blocklist): Promise<void> {
  // Electron keeps ONE onBeforeRequest listener per session; the blocker registers its own
  // in enableBlockingInSession, so we (re)register a combined listener afterwards.
  const blocklistOnly = (
    details: Electron.OnBeforeRequestListenerDetails,
    callback: Callback,
  ): void => callback({ cancel: blocklist.isBlocked(details.url) });

  // Custom blocklist is active immediately, even if the blocker download fails or is slow.
  session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, blocklistOnly);

  try {
    const blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(fetch, {
      path: path.join(app.getPath('userData'), 'adblock-cache.bin'),
      read: fs.promises.readFile,
      write: fs.promises.writeFile,
    });
    blocker.enableBlockingInSession(session);
    // Override the blocker's listener with a combined one: blocklist first, then the blocker.
    session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      if (blocklist.isBlocked(details.url)) {
        callback({ cancel: true });
        return;
      }
      blocker.onBeforeRequest(details, callback);
    });
  } catch (e) {
    console.error('[adblock] could not initialise ad blocker, custom blocklist only:', e);
  }
}
