import { describe, expect, it, vi } from "vitest";
import { CoordinatorError } from "./agent/coordinator";
import { type BridgeDeps, BridgeHandler } from "./bridge-handler";

vi.mock("electron", () => ({}));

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
