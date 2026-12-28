/**
 * Passkeys on a phone, in the window over the page: one request at a time, each with a helper process of
 * its own. Closing the helper's stdin cancels, which also happens if the browser dies. Nothing of a
 * request is logged: the code shown holds a one-time secret.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { BrowserWindow, type BaseWindow, type WebContents, type WebFrameMain } from "electron";
import { HELPER_STOPPED, type HelperEvent, helperLine, MAX_HELPER_OUTPUT, mayAskPasskey, parseHelperLine, parsePasskeyRequest, type PasskeyReply, type PasskeyView } from "../shared/passkey";
import { viewPreferences } from "./web-preferences";

/** How long a cancelled helper may take to tell the phone. */
const GRACE_MS = 3000;

export interface PasskeyDeps {
  /** The helper program, or `null` where there is none. */
  readonly helper: string | null;
  readonly window: BaseWindow;
  /** What the tab manager knows about the tab, or `null` when it is not a tab. */
  readonly tabFacts: (webContentsId: number) => { readonly isActive: boolean; readonly lastInputAt: number } | null;
}

interface Current {
  readonly contents: WebContents;
  readonly id: string;
  readonly cancel: () => void;
}

export class PhonePasskeys {
  private current: Current | null = null;
  private readonly endedAt = new WeakMap<WebContents, number>();
  /** The input whose request the page took back: it may make one other of it. */
  private readonly takenBack = new WeakMap<WebContents, number>();

  constructor(private readonly deps: PasskeyDeps) {}

  /** A page's request. The origin is the frame's as Chromium knows it, never what the page says. */
  async ask(contents: WebContents, frame: WebFrameMain | null, raw: unknown): Promise<PasskeyReply> {
    const { helper } = this.deps;
    const facts = this.deps.tabFacts(contents.id);
    const request = parsePasskeyRequest(raw);
    // An iframe never asks: the window could not tell the user who does.
    if (helper === null || facts === null || request === null || frame === null || frame !== contents.mainFrame || this.current !== null) {
      return { unavailable: true };
    }
    if (!mayAskPasskey({ ...facts, lastEndedAt: this.endedAt.get(contents) ?? 0, now: Date.now() })) {
      return { unavailable: true };
    }
    return new Promise((resolve) => {
      this.run(helper, contents, request.id, helperLine(frame.origin, request.ceremony), resolve);
    });
  }

  /** The page gave up on request `id`. */
  abort(contentsId: number, id: unknown): void {
    const { current } = this;
    if (current?.contents.id !== contentsId || current.id !== id) {
      return;
    }
    current.cancel();
    const input = this.deps.tabFacts(contentsId)?.lastInputAt;
    if (input !== undefined && this.takenBack.get(current.contents) !== input) {
      this.takenBack.set(current.contents, input);
      this.endedAt.delete(current.contents);
    }
  }

  /** Another tab came to the front, or the browser quits. */
  cancel(): void {
    this.current?.cancel();
  }

  private run(helper: string, contents: WebContents, id: string, line: string, resolve: (reply: PasskeyReply) => void): void {
    const child = spawn(helper, [], { env: {}, stdio: "pipe" });
    const dialog = new PasskeyWindow(this.deps.window, () => {
      cancel();
    });
    let failed: PasskeyReply | null = null;
    let isOver = false;
    const settle = (reply: PasskeyReply): void => {
      if (isOver) {
        return;
      }
      isOver = true;
      this.current = null;
      this.endedAt.set(contents, Date.now());
      contents.off("did-start-navigation", left);
      contents.off("did-navigate", cancel);
      contents.off("render-process-gone", cancel);
      contents.off("destroyed", cancel);
      stop(child);
      dialog.close();
      resolve(reply);
    };
    const cancel = (): void => {
      settle(failed ?? { error: "NotAllowedError" });
    };
    const left = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame && !isInPlace) {
        cancel();
      }
    };
    const hear = (event: HelperEvent): void => {
      if (isOver || failed !== null) {
        return;
      }
      if ("view" in event) {
        dialog.show(event.view);
      } else if (event.text === null) {
        settle(event.reply);
      } else {
        // The page is told once the user has read why. Until then a USB key can still answer it.
        failed = event.reply;
        dialog.show({ step: "failed", text: event.text });
        stop(child);
      }
    };
    this.current = { contents, id, cancel };
    contents.on("did-start-navigation", left);
    contents.on("did-navigate", cancel); // One that had started before the request.
    contents.on("render-process-gone", cancel);
    contents.once("destroyed", cancel);
    followLines(child, (text) => {
      hear(parseHelperLine(text));
    }, () => {
      hear(HELPER_STOPPED);
    });
    child.stdin.write(line);
  }
}

/** Calls `line` for each line the helper writes, `ended` when it is gone or says too much. */
function followLines(child: ChildProcessWithoutNullStreams, line: (text: string) => void, ended: () => void): void {
  let text = "";
  let total = 0;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    total += chunk.length;
    if (total > MAX_HELPER_OUTPUT) {
      ended();
      return;
    }
    const lines = (text + chunk).split("\n");
    text = lines.pop() ?? "";
    lines.forEach(line);
  });
  child.stderr.resume();
  child.stdin.on("error", () => undefined); // It may stop reading; how it ends is told by `close`.
  child.on("error", ended);
  child.on("close", ended);
}

function stop(child: ChildProcessWithoutNullStreams): void {
  child.stdin.end();
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, GRACE_MS);
  timer.unref();
  child.once("close", () => {
    clearTimeout(timer);
  });
}

/** The window: a sheet of the browser's on macOS. Its page has no bridge; closing it is all it can do. */
class PasskeyWindow {
  private readonly window: BrowserWindow;
  private readonly loaded: Promise<void>;

  constructor(parent: BaseWindow, closed: () => void) {
    this.window = new BrowserWindow({
      parent,
      modal: true,
      width: 380,
      height: 500,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      title: "Passkey",
      webPreferences: viewPreferences({ preload: "", devTools: false }),
    });
    this.window.setMenuBarVisibility(false);
    this.window.on("closed", closed);
    this.loaded = this.window.loadURL("chipper://passkey/").then(() => {
      if (!this.window.isDestroyed()) {
        this.window.show(); // Before the code: Bluetooth may wait for the user's permission.
      }
    });
    this.loaded.catch(() => undefined); // Closed meanwhile.
  }

  show(view: PasskeyView): void {
    void this.loaded
      .then(async () => {
        if (!this.window.isDestroyed()) {
          await this.window.webContents.executeJavaScript(`window.__chipper.show(${JSON.stringify(view)});`);
        }
      })
      .catch(() => undefined); // Closed meanwhile.
  }

  close(): void {
    if (!this.window.isDestroyed()) {
      this.window.destroy();
    }
  }
}
