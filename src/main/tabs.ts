import { BrowserWindow, WebContentsView } from 'electron';
import * as path from 'path';
import { resolveInput } from './address';
import type { Blocklist } from './blocklist';
import { shouldRevertOsFullscreen } from './fullscreen';
import { isInternalUrl } from './internal';
import { contentBounds } from './layout';
import { decideOpen, shouldCloseTab } from './popups';

export const CHROME_HEIGHT = 80;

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
  /** Tab whose page currently holds an HTML fullscreen (video, element.requestFullscreen()). */
  private htmlFullscreenTabId: number | null = null;
  /** True only while the OS fullscreen was asked for by the user (F11, chrome button, menu). */
  private userRequestedOsFullscreen = false;

  constructor(
    private readonly win: BrowserWindow,
    private readonly blocklist: Blocklist,
  ) {
    win.on('resize', () => this.layout());
    win.on('enter-full-screen', () => {
      // Safety net: the disableHtmlFullscreenWindowResize preference should already stop
      // an HTML fullscreen request from taking the window to OS fullscreen; if it still
      // happens, undo it unless the user asked for it.
      if (shouldRevertOsFullscreen(this.userRequestedOsFullscreen, this.htmlFullscreen())) {
        win.setFullScreen(false);
        return;
      }
      // Entered by another route (green button, menu role): that is a user request.
      if (!this.htmlFullscreen()) this.userRequestedOsFullscreen = true;
      this.settleAfterOsTransition();
    });
    win.on('leave-full-screen', () => {
      this.userRequestedOsFullscreen = false;
      this.settleAfterOsTransition();
    });
  }

  /** F11 / chrome button: real OS fullscreen, independent of HTML fullscreen. */
  toggleOsFullscreen(): void {
    const enter = !this.win.isFullScreen();
    this.userRequestedOsFullscreen = enter;
    this.win.setFullScreen(enter);
  }

  /**
   * Electron quirk (45.x, disableHtmlFullscreenWindowResize): when the window's OS fullscreen
   * state changed since the previous HTML fullscreen, the next requestFullscreen() stays
   * pending forever. A real size change of the tab view after the transition clears it, so
   * shave one pixel for a moment, then restore the exact layout.
   */
  private settleAfterOsTransition(): void {
    this.layout();
    const active = this.get(this.activeId);
    if (!active || this.htmlFullscreen()) return;
    const b = active.view.getBounds();
    active.view.setBounds({ ...b, height: Math.max(0, b.height - 1) });
    setTimeout(() => this.layout(), 50);
  }

  private htmlFullscreen(): boolean {
    return this.htmlFullscreenTabId !== null && this.htmlFullscreenTabId === this.activeId;
  }

  private setHtmlFullscreen(tab: Tab, on: boolean): void {
    if (on) {
      this.htmlFullscreenTabId = tab.id;
    } else if (this.htmlFullscreenTabId === tab.id) {
      this.htmlFullscreenTabId = null;
    }
    this.layout();
  }

  /** Forget any HTML fullscreen and ask the page to leave it (used when its tab is hidden). */
  private resetHtmlFullscreen(): void {
    const id = this.htmlFullscreenTabId;
    if (id === null) return;
    this.htmlFullscreenTabId = null;
    const wc = this.get(id)?.view.webContents;
    if (wc && !wc.isDestroyed()) {
      wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen()').catch(() => {});
    }
  }

  onChange(cb: (tabs: TabSnapshot[]) => void): void {
    this.listeners.push(cb);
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
    if (this.htmlFullscreenTabId === tab.id) this.htmlFullscreenTabId = null;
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
    if (this.htmlFullscreenTabId !== null && this.htmlFullscreenTabId !== id) this.resetHtmlFullscreen();
    this.activeId = id;
    this.layout();
    this.emit();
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
      this.dropIfEmpty(tab);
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
        this.dropIfEmpty(tab);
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

    wc.on('enter-html-full-screen', () => this.setHtmlFullscreen(tab, true));
    wc.on('leave-html-full-screen', () => this.setHtmlFullscreen(tab, false));
  }
}
