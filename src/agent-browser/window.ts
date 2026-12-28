/**
 * The window: the page, under a view of ours that covers it whole. So the user sees everything, and
 * no click nor key of theirs reaches the page. It never takes the focus by itself.
 */

import { join } from "node:path";
import { BaseWindow, ipcMain, screen, WebContentsView } from "electron";
import type { Viewport } from "../shared/library";
import { viewPreferences } from "../main/web-preferences";

/** Height of the band above the page, in `ui/agent-window.html` too. */
const BAND = 64;
/** Not one of `PAGE_HOSTS`: the everyday browser does not know this page. */
const PAGE = "chipper://agent-window/agent-window.html";

export interface Shown {
  readonly address: string;
  readonly size: string;
  readonly last: string;
}

export class PreviewWindow {
  readonly window: BaseWindow;
  private readonly cover: WebContentsView;
  private readonly loaded: Promise<void>;
  private state = "";

  constructor(
    title: string,
    private readonly stopped: () => void,
  ) {
    this.window = new BaseWindow({ width: 1000, height: 800, show: false, title, backgroundColor: "#ffffff" });
    this.cover = new WebContentsView({ webPreferences: viewPreferences({ preload: join(__dirname, "..", "preload", "preload.js"), devTools: false }) });
    this.cover.setBackgroundColor("#00000000");
    this.window.contentView.addChildView(this.cover);
    const { webContents } = this.cover;
    // The bridge of our pages: this one may say one thing only.
    ipcMain.handle("chipper:bridge", ({ sender, senderFrame }, raw: unknown) => {
      const isOurs = sender.id === webContents.id && senderFrame !== null && senderFrame === sender.mainFrame && senderFrame.url === PAGE;
      if (!isOurs || raw !== '{"op":"stop"}') {
        return { ok: false, message: "not allowed" };
      }
      stopped();
      return { ok: true, value: "" };
    });
    this.loaded = webContents.loadURL(PAGE);
    this.window.on("resize", () => {
      this.layout();
    });
    // The keys go to the cover, whatever was last in front.
    this.window.on("focus", () => {
      webContents.focus();
    });
    this.window.on("close", (event) => {
      event.preventDefault(); // It goes with the application, once the call under way was answered.
      this.stopped();
    });
    this.layout();
    this.window.showInactive();
  }

  get coverId(): number {
    return this.cover.webContents.id;
  }

  private layout(): void {
    const { width, height } = this.window.getContentBounds();
    this.cover.setBounds({ x: 0, y: 0, width, height });
  }

  /** Puts a page above the others, at its size: the window takes it as far as the screen allows. */
  show(view: WebContentsView, { width, height }: Viewport): void {
    const { contentView } = this.window;
    contentView.addChildView(view, Math.max(0, contentView.children.filter((one) => one !== view).length - 1));
    view.setBounds({ x: 0, y: BAND, width, height });
    const { workAreaSize } = screen.getDisplayMatching(this.window.getBounds());
    this.window.setContentSize(Math.min(width, workAreaSize.width), Math.min(height + BAND, workAreaSize.height));
    this.layout();
  }

  hide(view: WebContentsView): void {
    this.window.contentView.removeChildView(view);
  }

  tell(shown: Shown): void {
    const state = JSON.stringify(shown);
    if (state === this.state) {
      return;
    }
    this.state = state;
    void this.loaded
      .then(() => this.cover.webContents.executeJavaScript(`window.__chipper&&window.__chipper.onEvent(${state});`))
      .catch(() => {
        // The window is closing: nobody is left to tell.
      });
  }
}
