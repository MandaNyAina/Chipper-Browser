import { describe, expect, it, vi } from "vitest";
import { CoordinatorError } from "./agent/coordinator";
import { type BridgeDeps, BridgeHandler } from "./bridge-handler";

const menus = vi.hoisted((): { label: string }[][] => []);

vi.mock("electron", () => ({
  Menu: {
    buildFromTemplate: (template: { label: string }[]) => {
      menus.push(template);
      return { popup: () => undefined };
    },
  },
}));

const TAB = 7;

interface Setup {
  ready: boolean;
  busy?: boolean;
  /** The saved key is still being decrypted: not ready before that. */
  unlock?: Promise<void>;
}

function setup({ ready, busy = false, unlock }: Setup) {
  const calls: unknown[][] = [];
  let unlocked = unlock === undefined;
  const record =
    (name: string) =>
    (...args: unknown[]): void => {
      calls.push([name, ...args]);
    };
  const deps = {
    tabs: { has: () => true, loadTrusted: record("load") },
    agent: {
      coordinator: {
        ready: () => unlocked && ready,
        ask: (...args: unknown[]) => {
          record("ask")(...args);
          return busy ? Promise.reject(new CoordinatorError("a task is already running")) : Promise.resolve();
        },
      },
      settings: {
        unlock: async () => {
          await unlock;
          unlocked = true;
        },
      },
      setPanel: record("panel"),
      openSettings: record("settings"),
    },
    log: record("log"),
  } as unknown as BridgeDeps;
  const handler = new BridgeHandler(deps);
  const send = (message: object, sender: Parameters<BridgeHandler["handle"]>[0] = "home-page") =>
    handler.handle(sender, TAB, JSON.stringify(message));
  return { calls, send };
}

const ask = { op: "home.go", mode: "ask", text: "  find a train\nto Lyon  ", target: "agent" };
const askWeb = { ...ask, target: "web" };

describe("the home page's Ask", () => {
  it("ask with a ready agent opens the panel and starts the task without navigating", async () => {
    const { calls, send } = setup({ ready: true });
    expect(await send(ask)).toEqual({ ok: true, value: "agent" });
    expect(calls).toEqual([
      ["panel", true],
      ["ask", "find a train\nto Lyon", null],
    ]);
  });

  it("ask without a provider still loads claude.ai", async () => {
    const { calls, send } = setup({ ready: false });
    expect(await send(askWeb)).toEqual({ ok: true, value: "" });
    expect(calls).toEqual([["load", TAB, "https://claude.ai/new?q=find%20a%20train%0Ato%20Lyon"]]);
  });

  it("an ask goes nowhere when the page showed another target", async () => {
    const gone = setup({ ready: false });
    expect(await gone.send(ask)).toEqual({ ok: false, message: expect.stringContaining("nothing was sent") as string });
    expect(gone.calls).toEqual([]);
    const come = setup({ ready: true });
    expect(await come.send(askWeb)).toEqual({ ok: false, message: expect.stringContaining("nothing was sent") as string });
    expect(come.calls).toEqual([]);
  });

  it("an ask made while the saved key is decrypted waits, and never goes to claude.ai", async () => {
    for (const [message, expected] of [[ask, ["panel", "ask"]], [askWeb, []]] as const) {
      let release = (): void => undefined;
      const { calls, send } = setup({ ready: true, unlock: new Promise((resolve) => (release = resolve)) });
      const reply = send(message);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(calls).toEqual([]);
      release();
      expect((await reply).ok).toBe(message === ask);
      expect(calls.map(([name]) => name)).toEqual(expected);
    }
  });

  it("search is unchanged", async () => {
    const { calls, send } = setup({ ready: true });
    expect(await send({ op: "home.go", mode: "search", text: "trains" })).toEqual({ ok: true, value: "" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(["load", TAB]);
    expect(calls[0]?.[2]).toContain("q=trains");
  });

  it("ask while a task runs shows the refusal", async () => {
    const { calls, send } = setup({ ready: true, busy: true });
    expect(await send(ask)).toEqual({ ok: false, message: "a task is already running" });
    expect(calls.map(([name]) => name)).toEqual(["panel", "ask"]);
  });
});

describe("the home page's agent ops", () => {
  it("home.state waits for the saved key", async () => {
    const { send } = setup({ ready: true, unlock: Promise.resolve() });
    expect(await send({ op: "home.state" })).toEqual({ ok: true, value: JSON.stringify({ agentReady: true }) });
  });

  it("home.state says whether the agent is ready, and nothing else", async () => {
    for (const ready of [true, false]) {
      const { send } = setup({ ready });
      expect(await send({ op: "home.state" })).toEqual({ ok: true, value: JSON.stringify({ agentReady: ready }) });
    }
  });

  it("home.settings opens the settings page", async () => {
    const { calls, send } = setup({ ready: false });
    expect(await send({ op: "home.settings" })).toEqual({ ok: true, value: "" });
    expect(calls).toEqual([["settings"]]);
  });

  it("only the home page may send them", async () => {
    const { calls, send } = setup({ ready: true });
    for (const sender of ["toolbar", "blocklist-page", "history-page", "suggest-page", "agent-panel", "settings-page"] as const) {
      for (const op of ["home.state", "home.settings"]) {
        expect(await send({ op }, sender)).toEqual({ ok: false, message: "not allowed" });
      }
    }
    expect(calls).toEqual([]);
  });
});

describe("what a page may not do", () => {
  function handler(overrides: object): { handler: BridgeHandler; logged: string[] } {
    const logged: string[] = [];
    const deps = { log: (message: string) => logged.push(message), ...overrides } as unknown as BridgeDeps;
    return { handler: new BridgeHandler(deps), logged };
  }

  it("names a tab that is not there", async () => {
    const { handler: bridge } = handler({ tabs: { has: () => false } });
    expect(await bridge.handle("toolbar", null, JSON.stringify({ op: "tab.close", id: 3 }))).toEqual({ ok: false, message: "no such tab" });
  });

  it("is not told what went wrong inside, and neither is the log", async () => {
    const { handler: bridge, logged } = handler({
      tabs: {
        openInternal: () => {
          throw new TypeError("/Users/someone/secret");
        },
      },
    });
    expect(await bridge.handle("toolbar", null, JSON.stringify({ op: "history.open" }))).toEqual({ ok: false, message: "internal error" });
    expect(logged).toEqual(["bridge: internal error (TypeError)"]);
  });

  it("cannot make something without a tab go somewhere", async () => {
    const { handler: bridge } = handler({});
    expect(await bridge.handle("home-page", null, JSON.stringify({ op: "home.go", mode: "search", text: "x" }))).toEqual({ ok: false, message: "not allowed" });
  });
});

describe("the blocklist page", () => {
  it("gets the whole state after an edit, once the tabs it covers are closed", async () => {
    const calls: string[] = [];
    const deps = {
      tabs: { closeBlockedTabs: () => calls.push("close") },
      blocklist: {
        add: (pattern: string) => Promise.resolve(void calls.push(`add ${pattern}`)),
        list: () => [{ pattern: "a.test", enabled: true }, { pattern: "b.test", enabled: false }],
        lockedReason: null,
      },
      ads: { info: () => ({ lists: [] }) },
    } as unknown as BridgeDeps;
    const reply = await new BridgeHandler(deps).handle("blocklist-page", 1, JSON.stringify({ op: "blocklist.add", pattern: "a.test" }));
    expect(calls).toEqual(["add a.test", "close"]);
    expect(reply.ok && JSON.parse(reply.value)).toEqual({
      entries: [{ pattern: "a.test", enabled: true }, { pattern: "b.test", enabled: false }],
      blocked: 1,
      disabled: 1,
      locked: null,
      adLists: { lists: [] },
    });
  });
});

describe("the bookmarks menu", () => {
  it("shortens a long title without cutting a character in two", async () => {
    const deps = { tabs: {}, appWindow: {}, bookmarks: { list: () => [{ title: "\u{1F600}".repeat(80), url: "https://a.test/" }] } } as unknown as BridgeDeps;
    await new BridgeHandler(deps).handle("toolbar", null, JSON.stringify({ op: "bookmark.menu", x: 1, y: 1 }));
    expect(menus.at(-1)?.[0]?.label).toBe(`${"\u{1F600}".repeat(69)}…`);
  });
});

describe("the list under the address bar", () => {
  function listSetup() {
    const calls: unknown[][] = [];
    const record =
      (name: string) =>
      (...args: unknown[]): void => {
        calls.push([name, ...args]);
      };
    const deps = {
      tabs: { has: () => true },
      history: { clear: record("clear"), delete: record("delete"), recent: () => [], total: 0 },
      suggestions: {
        suggest: (op: { text: string }) => `rows for ${op.text}`,
        select: record("select"),
        hide: record("hide"),
        close: record("close"),
        pick: record("pick"),
      },
      log: record("log"),
    } as unknown as BridgeDeps;
    const handler = new BridgeHandler(deps);
    const send = (sender: Parameters<BridgeHandler["handle"]>[0], message: object) => handler.handle(sender, null, JSON.stringify(message));
    return { calls, send };
  }

  it("follows the toolbar, and takes a press from the list only", async () => {
    const { calls, send } = listSetup();
    expect(await send("toolbar", { op: "history.suggest", text: "ex", x: 1, y: 2, width: 3 })).toEqual({ ok: true, value: "rows for ex" });
    await send("toolbar", { op: "history.select", index: 1 });
    await send("toolbar", { op: "history.hide" });
    await send("suggest-page", { op: "history.pick", index: 0 });
    expect(calls).toEqual([["select", 1], ["hide"], ["pick", 0]]);
    expect(await send("toolbar", { op: "history.pick", index: 0 })).toMatchObject({ ok: false });
    expect(await send("suggest-page", { op: "history.suggest", text: "ex", x: 1, y: 2, width: 3 })).toMatchObject({ ok: false });
    expect(await send("home-page", { op: "history.suggest", text: "ex", x: 1, y: 2, width: 3 })).toMatchObject({ ok: false });
  });

  it("drops the rows when history is forgotten", async () => {
    const { calls, send } = listSetup();
    await send("history-page", { op: "history.clear" });
    await send("history-page", { op: "history.delete", url: "https://a.test/" });
    expect(calls).toEqual([["clear"], ["close"], ["delete", "https://a.test/"], ["close"]]);
  });
});
