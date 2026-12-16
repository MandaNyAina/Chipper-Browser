import { app } from 'electron';
import type { Session } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import fetch from 'cross-fetch';
import { ElectronBlocker } from '@ghostery/adblocker-electron';
import type { Blocklist } from './blocklist';
import { writeFileAtomicSync } from './fsutil';
import { isCacheStale, retryDelayMs, startupSources } from './adblock-policy';

type Callback = (response: { cancel?: boolean; redirectURL?: string }) => void;

const FETCH_TIMEOUT_MS = 2 * 60_000;

function bundlePath(): string {
  const base = app.isPackaged ? path.join(process.resourcesPath, 'resources') : path.join(app.getAppPath(), 'resources');
  return path.join(base, 'adblock-engine.bin');
}

function mtimeOrNull(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function loadEngine(file: string): ElectronBlocker | null {
  try {
    return ElectronBlocker.deserialize(fs.readFileSync(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[adblock] cannot load ${file}:`, e);
    return null;
  }
}

/**
 * Network blocking = custom blocklist first, then the ad/tracker engine. Electron keeps ONE
 * onBeforeRequest listener per session, so we register a combined one that reads the current
 * engine (swapped in place when a fresh one is fetched).
 *
 * Engine sources, in order: userData cache, bundled engine (built at package time), network.
 * Cache and bundle load synchronously so blocking is on from the first request. The cache is
 * refreshed in the background when it is 7+ days old (or absent), with retry backoff.
 */
export function installAdblock(session: Session, blocklist: Blocklist): void {
  const cacheFile = path.join(app.getPath('userData'), 'adblock-cache.bin');
  let current: ElectronBlocker | null = null;

  const combined = (details: Electron.OnBeforeRequestListenerDetails, callback: Callback): void => {
    if (blocklist.isBlocked(details.url)) {
      callback({ cancel: true });
      return;
    }
    if (current) current.onBeforeRequest(details, callback);
    else callback({});
  };
  // Custom blocklist is active immediately, whatever happens to the engine.
  session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, combined);

  const activate = (engine: ElectronBlocker): void => {
    if (current) {
      try {
        current.disableBlockingInSession(session);
      } catch {
        /* not enabled: nothing to undo */
      }
    }
    engine.enableBlockingInSession(session); // registers its own listeners (cosmetics, CSP)...
    current = engine;
    session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, combined); // ...we restore the combined one
  };

  const cacheMtime = mtimeOrNull(cacheFile);
  const bundle = bundlePath();
  let source: string | null = null;
  for (const s of startupSources(cacheMtime !== null, fs.existsSync(bundle))) {
    const engine = loadEngine(s === 'cache' ? cacheFile : bundle);
    if (engine) {
      activate(engine);
      source = s;
      break;
    }
  }
  console.log(`[adblock] engine loaded from ${source ?? 'nowhere (will fetch)'}`);

  // Refresh needed when there is no cache file, or it is stale, or no local engine loaded at all.
  if (source === null || isCacheStale(source === 'cache' ? cacheMtime : null, Date.now())) {
    scheduleRefresh(0, cacheFile, activate);
  }
}

async function fetchEngine(): Promise<ElectronBlocker> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout fetching ad lists')), FETCH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ElectronBlocker.fromPrebuiltAdsAndTracking(fetch), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs now (attempt 0) or after the backoff delay; on failure logs and reschedules, never throws. */
function scheduleRefresh(attempt: number, cacheFile: string, activate: (e: ElectronBlocker) => void): void {
  const run = async (): Promise<void> => {
    try {
      const engine = await fetchEngine();
      writeFileAtomicSync(cacheFile, engine.serialize());
      activate(engine);
      console.log('[adblock] ad lists refreshed');
    } catch (e) {
      const delay = retryDelayMs(attempt);
      console.error(`[adblock] refresh failed (attempt ${attempt + 1}), retrying in ${delay / 60_000} min:`, e);
      scheduleRefresh(attempt + 1, cacheFile, activate);
    }
  };
  if (attempt === 0) {
    void run();
    return;
  }
  setTimeout(() => void run(), retryDelayMs(attempt - 1)).unref();
}
