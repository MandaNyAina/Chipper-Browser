/**
 * Runs the operations our own pages ask for (see `shared/bridge`). Every message is parsed into
 * a typed op, checked against the page that sent it, and only then executed. The page never
 * names a URL to load for itself: `home.go` carries a mode, a text and where the page said the
 * text goes, and the URL is built here.
 *
 * Replies are JSON strings (or empty) in the shapes the pages already read.
 */

import { Menu } from "electron";
import { BridgeError, opAllowed, opTabId, parseMessage, type Op, type Sender } from "../shared/bridge";
import { resolveInput } from "../shared/address";
import { HomeError, submissionUrl, validateText } from "../shared/home";
import { clipText } from "../shared/text";
import type { AdEngine } from "./ad-engine";
import { isShownError, type PanelDeps, runAgentOp } from "./agent/panel-bridge";
import { BLOCKLIST_URL, HISTORY_URL, type TabManager } from "./tab-manager";
import { BlocklistError, type BlocklistStore } from "./stores/blocklist-store";
import { BookmarkError, type BookmarkStore } from "./stores/bookmark-store";
import type { HistoryStore } from "./stores/history-store";
import type { Suggestions } from "./suggestions";
import type { AppWindow } from "./window";

/** What the preload hands back to the page. */
export type BridgeReply = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

/** What the handler works with. */
export interface BridgeDeps {
  readonly tabs: TabManager;
  readonly bookmarks: BookmarkStore;
  readonly history: HistoryStore;
  /** The list under the address bar. */
  readonly suggestions: Suggestions;
  readonly blocklist: BlocklistStore;
  readonly ads: AdEngine;
  readonly appWindow: AppWindow;
  readonly agent: PanelDeps;
  /** Installs the update shown by the toolbar. Ends at once: the toolbar follows by events. */
  readonly installUpdate: () => void;
  /** Logs a message that carries no user data. */
  readonly log: (message: string) => void;
}

type HomeGo = Extract<Op, { op: "home.go" }>;

/** Runs `work`; what it refuses about the text is shown on the page. */
function shownHomeError<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof HomeError ? new BridgeError(error.message) : error;
  }
}

const fail = (message: string): BridgeReply => ({ ok: false, message });

/** The bridge dispatcher. */
export class BridgeHandler {
  constructor(private readonly deps: BridgeDeps) {}

  /**
   * Handles one message.
   *
   * @param sender which of our pages sent it (decided by the main process)
   * @param senderTabId the tab that page lives in, or `null` for the toolbar
   * @param raw the message as the page sent it
   */
  async handle(sender: Sender, senderTabId: number | null, raw: string): Promise<BridgeReply> {
    try {
      const op = parseMessage(raw);
      if (!opAllowed(sender, op)) {
        return fail("not allowed");
      }
      const named = opTabId(op);
      if (named !== null && !this.deps.tabs.has(named)) {
        return fail("no such tab");
      }
      return { ok: true, value: await this.run(op, senderTabId) };
    } catch (error) {
      if (error instanceof BridgeError || error instanceof BlocklistError || error instanceof BookmarkError || isShownError(error)) {
        return fail(error.message);
      }
      this.deps.log(`bridge: internal error (${error instanceof Error ? error.name : "unknown"})`);
      return fail("internal error");
    }
  }

  private async run(op: Op, senderTabId: number | null): Promise<string> {
    const { tabs } = this.deps;
    switch (op.op) {
      case "tab.new":
        tabs.create({ url: op.url === null ? null : resolveInput(op.url) });
        return "";
      case "tab.close":
        tabs.close(op.id);
        return "";
      case "tab.activate":
        tabs.activate(op.id);
        return "";
      case "tab.navigate":
        tabs.navigate(op.id, op.input);
        return "";
      case "tab.back":
        tabs.back(op.id);
        return "";
      case "tab.forward":
        tabs.forward(op.id);
        return "";
      case "tab.reload":
        tabs.reload(op.id);
        return "";
      case "tab.stop":
        tabs.stop(op.id);
        return "";
      case "bookmark.toggle":
        return this.toggleBookmark();
      case "bookmark.menu":
        this.showBookmarkMenu();
        return "";
      case "os.fullscreen.toggle":
        this.deps.appWindow.toggleFullscreen();
        return "";
      case "blocklist.open":
        tabs.openInternal(BLOCKLIST_URL);
        return "";
      case "history.open":
        tabs.openInternal(HISTORY_URL);
        return "";
      case "blocklist.list":
        return this.blocklistState();
      case "blocklist.add":
        await this.deps.blocklist.add(op.pattern);
        return this.afterBlocklistEdit();
      case "blocklist.remove":
        await this.deps.blocklist.remove(op.pattern);
        return this.afterBlocklistEdit();
      case "blocklist.set_enabled":
        await this.deps.blocklist.setEnabled(op.pattern, op.enabled);
        return this.afterBlocklistEdit();
      case "home.go":
        return op.mode === "ask" ? this.homeAsk(op, senderTabId) : this.homeGo(op, senderTabId);
      case "home.state":
        await this.deps.agent.settings.unlock();
        return JSON.stringify({ agentReady: this.deps.agent.coordinator.ready() });
      case "home.settings":
        this.deps.agent.openSettings();
        return "";
      case "history.list":
        return this.historyState(op.query);
      case "history.delete":
        this.deps.history.delete(op.url);
        this.deps.suggestions.close();
        return this.historyState("");
      case "history.clear":
        this.deps.history.clear();
        this.deps.suggestions.close();
        return this.historyState("");
      case "history.suggest":
        return this.deps.suggestions.suggest(op);
      case "history.select":
        this.deps.suggestions.select(op.index);
        return "";
      case "history.hide":
        this.deps.suggestions.hide();
        return "";
      case "history.pick":
        this.deps.suggestions.pick(op.index);
        return "";
      case "agent.toggle":
        this.deps.agent.setPanel(!this.deps.appWindow.isPanelOpen);
        return "";
      case "update.install":
        this.deps.installUpdate();
        return "";
      default:
        // Everything left is the agent's: the compiler checks that none is missing there.
        return runAgentOp(op, this.deps.agent);
    }
  }

  private async toggleBookmark(): Promise<string> {
    const page = this.deps.tabs.activePage();
    if (page !== null) {
      await this.deps.bookmarks.toggle(page.title, page.url);
    }
    return "";
  }

  /** Pops the bookmarks menu where the mouse is (the user just clicked its button). */
  private showBookmarkMenu(): void {
    const { tabs, bookmarks, appWindow } = this.deps;
    const entries = bookmarks.list();
    const template: Electron.MenuItemConstructorOptions[] =
      entries.length === 0
        ? [{ label: "No bookmarks yet", enabled: false }]
        : entries.map((bookmark) => ({
            label: bookmark.title.length > 70 ? `${clipText(bookmark.title, 69)}…` : bookmark.title,
            click: () => {
              const id = tabs.activeId;
              if (id !== null) {
                tabs.navigate(id, bookmark.url);
              }
            },
          }));
    Menu.buildFromTemplate(template).popup({
      callback: () => {
        appWindow.emit({ type: "menu.closed" });
      },
    });
  }

  /** The home page's Ask. It only goes where the page told the user it goes. */
  private async homeAsk(op: HomeGo, senderTabId: number | null): Promise<string> {
    const { settings, coordinator } = this.deps.agent;
    // Before that, an agent that is set up looks like none.
    await settings.unlock();
    const target = coordinator.ready() ? "agent" : "web";
    if (op.target !== target) {
      throw new BridgeError(
        target === "agent"
          ? "The agent is now set up, so nothing was sent. Press Enter again to run it."
          : "The agent is not ready, so nothing was sent. Press Enter again to send your prompt to claude.ai.",
      );
    }
    return target === "agent" ? this.askAgent(op.text) : this.homeGo(op, senderTabId);
  }

  /** A new conversation, shown in the panel. */
  private async askAgent(text: string): Promise<string> {
    const prompt = shownHomeError(() => validateText(text));
    // Opened first: a refusal ("a task is already running") is about what the panel shows.
    this.deps.agent.setPanel(true);
    await this.deps.agent.coordinator.ask(prompt, null);
    return "agent";
  }

  private homeGo(op: HomeGo, senderTabId: number | null): string {
    if (senderTabId === null) {
      throw new BridgeError("not allowed");
    }
    this.deps.tabs.loadTrusted(senderTabId, shownHomeError(() => submissionUrl(op.mode, op.text)));
    return "";
  }

  private afterBlocklistEdit(): string {
    this.deps.tabs.closeBlockedTabs();
    return this.blocklistState();
  }

  /** The blocklist page's whole state, so it re-renders from what we hold. */
  private blocklistState(): string {
    const { blocklist, ads } = this.deps;
    const entries = blocklist.list().map(({ pattern, enabled }) => ({ pattern, enabled }));
    const disabled = entries.filter((entry) => !entry.enabled).length;
    return JSON.stringify({
      entries,
      blocked: entries.length - disabled,
      disabled,
      locked: blocklist.lockedReason,
      adLists: ads.info(),
    });
  }

  private historyState(query: string): string {
    const { history } = this.deps;
    const entries = history.recent(query).map((entry) => ({ url: entry.url, title: entry.title, last: entry.last }));
    return JSON.stringify({ entries, total: history.total });
  }
}
