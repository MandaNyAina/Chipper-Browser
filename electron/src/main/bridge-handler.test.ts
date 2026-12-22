import { describe, expect, it, vi } from "vitest";
import { CoordinatorError } from "./agent/coordinator";
import { type BridgeDeps, BridgeHandler } from "./bridge-handler";

vi.mock("electron", () => ({}));

const TAB = 7;

function setup({ ready, busy = false }: { ready: boolean; busy?: boolean }) {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    (...args: unknown[]): void => {
      calls.push([name, ...args]);
    };
  const deps = {
    tabs: { has: () => true, loadTrusted: record("load") },
    agent: {
      coordinator: {
        ready: () => ready,
        ask: (...args: unknown[]) => {
          record("ask")(...args);
          return busy ? Promise.reject(new CoordinatorError("a task is already running")) : Promise.resolve();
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

const ask = { op: "home.go", mode: "ask", text: "  find a train\nto Lyon  " };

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
    expect(await send(ask)).toEqual({ ok: true, value: "" });
    expect(calls).toEqual([["load", TAB, "https://claude.ai/new?q=find%20a%20train%0Ato%20Lyon"]]);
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
