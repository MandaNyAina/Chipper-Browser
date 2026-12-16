import { BrowserWindow, WebContentsView } from 'electron';
import { resolveInput } from './address';
import type { Blocklist } from './blocklist';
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

  constructor(
    private readonly win: BrowserWindow,
    private readonly blocklist: Blocklist,
  ) {
    win.on('resize', () => this.layout());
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
    const view = new WebContentsView({
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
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
    this.activeId = id;
    this.layout();
    this.emit();
  }

  navigate(id: number, input: string): void {
    const tab = this.get(id);
    if (tab) this.load(tab, resolveInput(input));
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
    const b = contentBounds(this.win.getContentBounds(), CHROME_HEIGHT, false);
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
  }
}
