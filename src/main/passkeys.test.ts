import { EventEmitter } from "node:events";
import type { PassThrough } from "node:stream";
import type { WebContents, WebFrameMain } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PhonePasskeys, type PasskeyDeps } from "./passkeys";

interface FakeHelper extends EventEmitter {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly options: unknown;
}
interface FakeWindow extends EventEmitter {
  url: string;
  gone: boolean;
  readonly shown: string[];
  readonly options: { webPreferences: { preload: string } };
}

const made = vi.hoisted(() => ({ helpers: [] as FakeHelper[], windows: [] as FakeWindow[] }));

vi.mock("node:child_process", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  const { PassThrough: Pipe } = await import("node:stream");
  return {
    spawn: (_path: string, _args: string[], options: unknown) => {
      const child = Object.assign(new Emitter(), { stdin: new Pipe(), stdout: new Pipe(), stderr: new Pipe(), options, kill: () => true });
      made.helpers.push(child);
      return child;
    },
  };
});

vi.mock("electron", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    BrowserWindow: class extends Emitter {
      url = "";
      gone = false;
      readonly shown: string[] = [];
      readonly webContents = { executeJavaScript: (code: string) => Promise.resolve(this.shown.push(code)) };
      constructor(readonly options: FakeWindow["options"]) {
        super();
        made.windows.push(this);
      }
      setMenuBarVisibility = (): void => undefined;
      loadURL = (url: string): Promise<void> => {
        this.url = url;
        return Promise.resolve();
      };
      isDestroyed = (): boolean => this.gone;
      show = (): void => undefined;
      destroy = (): void => {
        this.gone = true;
        this.emit("closed");
      };
    },
  };
});

const ORIGIN = "https://login.example.com";
const UNAVAILABLE = { unavailable: true };
const request = (id = "1", ceremony: unknown = { type: "get" }): string => JSON.stringify({ id, ceremony });

let facts: ReturnType<PasskeyDeps["tabFacts"]>;
let page: WebContents;
let frame: WebFrameMain;
let passkeys: PhonePasskeys;

beforeEach(() => {
  made.helpers.length = 0;
  made.windows.length = 0;
  facts = { isActive: true, lastInputAt: Date.now() };
  frame = { origin: ORIGIN } as unknown as WebFrameMain;
  page = Object.assign(new EventEmitter(), { id: 7, mainFrame: frame }) as unknown as WebContents;
  passkeys = new PhonePasskeys({ helper: "/helper", window: {} as unknown as PasskeyDeps["window"], tabFacts: () => facts });
});

const helper = (index = 0): FakeHelper => {
  const found = made.helpers[index];
  if (found === undefined) {
    throw new Error("no helper was started");
  }
  return found;
};
const say = (event: unknown): boolean => helper().stdout.push(`${JSON.stringify(event)}\n`);
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("a passkey on a phone", () => {
  it("gives the helper the frame's origin, whatever the page says, and nothing of the environment", () => {
    void passkeys.ask(page, frame, request("1", { type: "get", origin: "https://bank.example" }));
    expect(JSON.parse(String(helper().stdin.read()))).toEqual({ v: 1, origin: ORIGIN, ceremony: { type: "get", origin: "https://bank.example" } });
    expect(helper().options).toMatchObject({ env: {} });
  });

  it("shows each step in a window without a bridge, then gives the page the answer", async () => {
    const reply = passkeys.ask(page, frame, request());
    say({ event: "connecting" });
    say({ event: "done", response: { id: "a" } });
    await expect(reply).resolves.toEqual({ ok: { id: "a" } });
    const [window] = made.windows;
    expect(window).toMatchObject({ url: "chipper://passkey/", gone: true, options: { webPreferences: { preload: "" } } });
    expect(helper().stdin.writableEnded).toBe(true);
  });

  it("says what went wrong, and tells the page only once the user has closed that", async () => {
    let answer: unknown = null;
    const reply = passkeys.ask(page, frame, request()).then((told) => (answer = told));
    say({ event: "failed", error: "SecurityError", reason: "site" });
    await settled();
    helper().emit("close");
    await settled();
    // A USB key can still answer the page meanwhile.
    expect(answer).toBeNull();
    expect(made.windows[0]?.gone).toBe(false);
    expect(made.windows[0]?.shown.at(-1)).toContain("may not use the passkeys");
    expect(helper().stdin.writableEnded).toBe(true);
    made.windows[0]?.emit("closed");
    await reply;
    expect(answer).toEqual({ error: "SecurityError" });
  });

  it("closes what went wrong when another tab comes to the front", async () => {
    const reply = passkeys.ask(page, frame, request());
    say({ event: "failed", error: "NotAllowedError", reason: "bluetooth" });
    await settled();
    passkeys.cancel();
    await expect(reply).resolves.toEqual({ error: "NotAllowedError" });
    expect(made.windows[0]?.gone).toBe(true);
  });

  it("lets a page take its request back and make one other, once for each thing the user does", async () => {
    void passkeys.ask(page, frame, request("1"));
    passkeys.abort(7, "1");
    void passkeys.ask(page, frame, request("2"));
    expect(made.helpers).toHaveLength(2);
    passkeys.abort(7, "2");
    await expect(passkeys.ask(page, frame, request("3"))).resolves.toEqual(UNAVAILABLE);
  });

  it("leaves Chromium's own answer alone where it is not offered", async () => {
    const iframe = { origin: ORIGIN } as unknown as WebFrameMain;
    await expect(passkeys.ask(page, iframe, request())).resolves.toEqual(UNAVAILABLE);
    await expect(passkeys.ask(page, null, request())).resolves.toEqual(UNAVAILABLE);
    await expect(passkeys.ask(page, frame, "{")).resolves.toEqual(UNAVAILABLE);
    facts = { isActive: false, lastInputAt: Date.now() };
    await expect(passkeys.ask(page, frame, request())).resolves.toEqual(UNAVAILABLE);
    facts = { isActive: true, lastInputAt: 0 };
    await expect(passkeys.ask(page, frame, request())).resolves.toEqual(UNAVAILABLE);
    facts = null;
    await expect(passkeys.ask(page, frame, request())).resolves.toEqual(UNAVAILABLE);
    expect(made.helpers).toHaveLength(0);
  });

  it("takes one request at a time, and no other before the user does something again", async () => {
    const first = passkeys.ask(page, frame, request());
    await expect(passkeys.ask(page, frame, request("2"))).resolves.toEqual(UNAVAILABLE);
    passkeys.cancel();
    await expect(first).resolves.toEqual({ error: "NotAllowedError" });
    await expect(passkeys.ask(page, frame, request("3"))).resolves.toEqual(UNAVAILABLE);
    facts = { isActive: true, lastInputAt: Date.now() + 1000 };
    void passkeys.ask(page, frame, request("4"));
    expect(made.helpers).toHaveLength(2);
  });

  it.each<[string, () => void]>([
    ["the user closes the window", () => made.windows[0]?.emit("closed")],
    ["the page is left", () => page.emit("did-start-navigation", {}, "https://other.example/", false, true)],
    ["the page is closed", () => page.emit("destroyed")],
    ["the page gives up", () => { passkeys.abort(7, "1"); }],
    ["the page's navigation arrives", () => page.emit("did-navigate")],
    ["the page crashes", () => page.emit("render-process-gone")],
  ])("ends, for the page and the helper, when %s", async (_what, happen) => {
    const reply = passkeys.ask(page, frame, request());
    happen();
    await expect(reply).resolves.toEqual({ error: "NotAllowedError" });
    expect(helper().stdin.writableEnded).toBe(true);
  });

  it.each<[string, () => void]>([
    ["dies", () => helper().emit("close")],
    ["says too much", () => helper().stdout.push("x".repeat(300 * 1024))],
  ])("says the connection was lost when the helper %s", async (_what, happen) => {
    void passkeys.ask(page, frame, request());
    happen();
    await settled();
    expect(made.windows[0]?.shown.at(-1)).toContain("connection to the phone was lost");
    expect(helper().stdin.writableEnded).toBe(true);
  });

  it("goes on when a frame, a place in the page or another request ends", async () => {
    let isOver = false;
    void passkeys.ask(page, frame, request()).then(() => (isOver = true));
    page.emit("did-start-navigation", {}, "https://ads.example/", false, false);
    page.emit("did-start-navigation", {}, `${ORIGIN}/#a`, true, true);
    passkeys.abort(7, "2");
    passkeys.abort(8, "1");
    await settled();
    expect(isOver).toBe(false);
  });
});
