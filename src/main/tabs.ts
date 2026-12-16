import { BrowserWindow, WebContentsView } from 'electron';
import * as path from 'path';
import { resolveInput } from './address';
import type { Blocklist } from './blocklist';
import {
  initialFullscreenState,
  isHtmlFullscreenActive,
  reduceFullscreen,
  type FullscreenEvent,
  type FullscreenState,
} from './fullscreen';
import { isInternalUrl } from './internal';
import { contentBounds } from './layout';
import { decideOpen, shouldCloseTab } from './popups';

export const CHROME_HEIGHT = 80;
const BLOCKED_NOTICE = 'Adresse bloquée par la liste';

interface Tab {
  id: number;
  view: WebContentsView;
  committed: boolean;
}

export interface TabSnapshot {
  id: number;
  title: string;
  url: string;
  active: boolean;
}

export class TabManager {
  private tabs: Tab[] = [];
  private activeId = -1;
  private nextId = 1;
  private listeners: Array<(tabs: TabSnapshot[]) => void> = [];
  private noticeListeners: Array<(message: string) => void> = [];
  /** HTML fullscreen / OS fullscreen bookkeeping; transitions live in fullscreen.ts. */
  private fs: FullscreenState = initialFullscreenState;

  constructor(
    private readonly win: BrowserWindow,
    private readonly blocklist: Blocklist,
  ) {
    win.on('resize', () => this.layout());
    win.on('enter-full-screen', () => {
      // Safety net: the disableHtmlFullscreenWindowResize preference should already stop
      // an HTML fullscreen request from taking the window to OS fullscreen; if it still
      // happens, undo it unless the user asked for it.
      if (this.dispatch({ type: 'os-entered', activeId: this.activeId }).revertOs) {
        win.setFullScreen(false);
        return;
      }
      this.settleAfterOsTransition();
    });
    win.on('leave-full-screen', () => {
      this.dispatch({ type: 'os-left' });
      this.settleAfterOsTransition();
    });
  }

  /** F11 / chrome button: real OS fullscreen, independent of HTML fullscreen. */
  toggleOsFullscreen(): void {
    const enter = !this.win.isFullScreen();
    this.dispatch({ type: 'user-os-request', enter });
    this.win.setFullScreen(enter);
  }

  /**
   * Electron quirk (45.x, disableHtmlFullscreenWindowResize): when the window's OS fullscreen
   * state changed since the previous HTML fullscreen, the next requestFullscreen() stays
   * pending forever. A real size change of the tab view after the transition clears it, so
   * shave one pixel for a moment, then restore the exact layout.
   */
  private settleAfterOsTransition(): void {
    if (this.win.isDestroyed()) return;
    this.layout();
    const active = this.get(this.activeId);
    if (!active || active.view.webContents.isDestroyed() || this.htmlFullscreen()) return;
    const b = active.view.getBounds();
    active.view.setBounds({ ...b, height: Math.max(0, b.height - 1) });
    setTimeout(() => {
      if (!this.win.isDestroyed()) this.layout();
    }, 50);
  }

  private htmlFullscreen(): boolean {
    return isHtmlFullscreenActive(this.fs, this.activeId);
  }

  /** Feeds the fullscreen state machine and applies its side effect on the hidden page. */
  private dispatch(event: FullscreenEvent): { revertOs: boolean } {
    const { state, effects } = reduceFullscreen(this.fs, event);
    this.fs = state;
    if (effects.exitHtmlIn !== null) {
      const wc = this.get(effects.exitHtmlIn)?.view.webContents;
      if (wc && !wc.isDestroyed()) {
        wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen()').catch(() => {});
      }
    }
    return { revertOs: effects.revertOs };
  }

  onChange(cb: (tabs: TabSnapshot[]) => void): void {
    this.listeners.push(cb);
  }

  /** Short, non-blocking messages for the chrome (e.g. a blocked address). */
  onNotice(cb: (message: string) => void): void {
    this.noticeListeners.push(cb);
  }

  private notify(message: string): void {
    for (const l of this.noticeListeners) l(message);
  }

  snapshot(): TabSnapshot[] {
    return this.tabs.map((t) => ({
      id: t.id,
      title: t.view.webContents.getTitle() || 'Nouvel onglet',
      url: t.view.webContents.getURL(),
      active: t.id === this.activeId,
    }));
  }

  newTab(url = 'about:blank'): number {
    // Only shiper:// internal pages get the page preload; ordinary tabs never do.
    const internal = isInternalUrl(url);
    const view = new WebContentsView({
      webPreferences: {
        ...(internal ? { preload: path.join(__dirname, 'preload-pages.js') } : {}),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Electron's default is to put the whole OS window in fullscreen when a page calls
        // requestFullscreen(). This option stops that; the page still gets HTML fullscreen
        // and we make its view fill the window (see layout()).
        disableHtmlFullscreenWindowResize: true,
      },
    });
    const tab: Tab = { id: this.nextId++, view, committed: false };
    this.tabs.push(tab);
    this.win.contentView.addChildView(view);
    this.wire(tab);
    this.activate(tab.id);
    if (url !== 'about:blank') this.load(tab, url);
    return tab.id;
  }

  close(id: number): void {
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx === -1) return;
    const [tab] = this.tabs.splice(idx, 1);
    this.dispatch({ type: 'tab-gone', tabId: tab.id });
    this.win.contentView.removeChildView(tab.view);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    if (this.tabs.length === 0) {
      this.newTab('about:blank');
      return;
    }
    if (this.activeId === id) {
      this.activate(this.tabs[Math.min(idx, this.tabs.length - 1)].id);
    } else {
      this.emit();
    }
  }

  activate(id: number): void {
    if (!this.tabs.some((t) => t.id === id)) return;
    this.dispatch({ type: 'activate', tabId: id });
    this.activeId = id;
    this.layout();
    this.emit();
    const wc = this.get(id)?.view.webContents;
    if (wc && !wc.isDestroyed()) wc.focus();
  }

  navigate(id: number, input: string): void {
    const tab = this.get(id);
    if (!tab) return;
    const url = resolveInput(input);
    if (isInternalUrl(url)) {
      // Internal pages need their own preload, chosen at view creation: open a fresh tab.
      const wasEmpty = !tab.committed;
      this.newTab(url);
      if (wasEmpty) this.close(tab.id);
      return;
    }
    this.load(tab, url);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
  }

  goBack(id: number): void {
    this.get(id)?.view.webContents.navigationHistory.goBack();
  }

  goForward(id: number): void {
    this.get(id)?.view.webContents.navigationHistory.goForward();
  }

  reload(id: number): void {
    this.get(id)?.view.webContents.reload();
  }

  activeTabId(): number {
    return this.activeId;
  }

  private get(id: number): Tab | undefined {
    return this.tabs.find((t) => t.id === id);
  }

  private load(tab: Tab, url: string): void {
    if (this.blocklist.isBlocked(url)) {
      this.notify(BLOCKED_NOTICE);
      this.dropIfEmpty(tab);
      this.emit(); // put the real URL back in the address bar
      return;
    }
    tab.view.webContents.loadURL(url).catch(() => {
      /* aborted or blocked loads are expected */
    });
  }

  private dropIfEmpty(tab: Tab): void {
    if (!tab.committed) setImmediate(() => this.close(tab.id));
  }

  private layout(): void {
    const b = contentBounds(this.win.getContentBounds(), CHROME_HEIGHT, this.htmlFullscreen());
    for (const t of this.tabs) {
      t.view.setBounds(b);
      t.view.setVisible(t.id === this.activeId);
    }
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const l of this.listeners) l(snap);
  }

  private wire(tab: Tab): void {
    const wc = tab.view.webContents;

    wc.setWindowOpenHandler(({ url }) => {
      if (decideOpen(url, this.blocklist.list()) === 'open-tab') this.newTab(url);
      return { action: 'deny' };
    });

    const guard = (event: Electron.Event, url: string): void => {
      if (this.blocklist.isBlocked(url)) {
        event.preventDefault();
        this.notify(BLOCKED_NOTICE);
        this.dropIfEmpty(tab);
        this.emit();
      }
    };
    wc.on('will-navigate', (event, url) => guard(event, url));
    wc.on('will-redirect', (event, url) => guard(event, url));

    const afterNavigate = (_e: unknown, url: string): void => {
      if (url !== 'about:blank') tab.committed = true;
      if (shouldCloseTab(url, this.blocklist.list())) {
        setImmediate(() => this.close(tab.id));
        return;
      }
      this.emit();
    };
    wc.on('did-navigate', afterNavigate);
    wc.on('did-navigate-in-page', afterNavigate);

    wc.on('page-title-updated', () => this.emit());

    wc.on('enter-html-full-screen', () => {
      this.dispatch({ type: 'enter-html', tabId: tab.id });
      this.layout();
    });
    wc.on('leave-html-full-screen', () => {
      this.dispatch({ type: 'leave-html', tabId: tab.id });
      this.layout();
    });
    // A crashed or destroyed fullscreen tab must not leave the toolbar hidden.
    const gone = (): void => {
      this.dispatch({ type: 'tab-gone', tabId: tab.id });
      if (!this.win.isDestroyed()) this.layout();
    };
    wc.on('render-process-gone', gone);
    wc.on('destroyed', gone);
  }
}
