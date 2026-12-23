import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentToMain, MainToAgent, ToolName } from "../../shared/agent-protocol";
import type { Entry, LibraryStep } from "../../shared/library";
import { AgentFiles } from "../stores/agent-files";
import { AgentSettingsStore } from "../stores/agent-settings-store";
import { ApprovalStore } from "../stores/approval-store";
import { LibraryStore } from "../stores/library-store";
import { AgentCoordinator, type AgentTab } from "./coordinator";
import { type BrowserDriver, type Inspected, UncertainError } from "./driver";

const SHOP = "https://shop.example";
const OPEN: LibraryStep = { do: "open", url: `${SHOP}/` };
const READ: LibraryStep = { do: "read", target: null, as: "page" };
const SEND: LibraryStep = { do: "click", target: { role: "button", name: "Send", within: [], frame: SHOP } };

let dir: string;
let settings: AgentSettingsStore;
let approvals: ApprovalStore;
let files: AgentFiles;
let library: LibraryStore;
let agent: AgentCoordinator;
let done: string[];
let released: number;
let links: number;
/** Holds the click back until it is called. */
let land: (() => void) | null;
let holdsClick: boolean;
let isLost: boolean;
let tell: (message: AgentToMain) => void;
let sent: MainToAgent[];

/** One page with a "Send" button. What a replay does not use is not there. */
function tabOf(id: number): AgentTab {
  let url = "about:blank";
  const inspected: Inspected = {
    element: { role: "button", name: "Send", tag: "button", inputType: "button", href: null, inForm: false, searchField: false, secret: false, expandable: false, unique: true },
    position: "1,1 (1 of 1)", pageText: "", frameUrl: `${SHOP}/`, token: "t",
  };
  const driver: Partial<BrowserDriver> = {
    currentUrl: () => url,
    sources: () => [url],
    open: (to) => {
      url = to;
      done.push(`open ${to}`);
      return Promise.resolve();
    },
    snapshot: () => Promise.resolve("Send"),
    targetFor: () => Promise.resolve(null),
    readText: () => Promise.resolve("Sales: 12"),
    find: () => Promise.resolve({ ref: "e1" }),
    inspect: () => Promise.resolve(inspected),
    click: async () => {
      if (holdsClick) {
        await new Promise<void>((resolve) => (land = resolve));
      }
      done.push("click");
      if (isLost) {
        throw new UncertainError("unknown");
      }
    },
  };
  return {
    webContentsId: id,
    driver: driver as BrowserDriver,
    owns: (other) => other === id,
    closed: () => false,
    release: () => {
      released += 1;
    },
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-replay-"));
  const agentDir = join(dir, "agent");
  settings = new AgentSettingsStore(agentDir, { isAvailable: () => true, encrypt: (text) => Buffer.from(text), decrypt: (data) => data.toString() });
  approvals = new ApprovalStore(agentDir);
  files = new AgentFiles(agentDir);
  library = new LibraryStore(dir);
  await Promise.all([settings.load(), approvals.load()]);
  done = [];
  released = links = 0;
  land = null;
  holdsClick = isLost = false;
  sent = [];
  agent = new AgentCoordinator({
    link: () => {
      links += 1;
      return { send: (message) => sent.push(message), onMessage: (listener) => (tell = listener), onExit: () => undefined };
    },
    openTab: () => tabOf(7),
    settings, approvals, files, library, skillsDir: "/skills", allowLoopback: false, changed: () => undefined,
  });
});
afterEach(async () => {
  agent.stop();
  await agent.flush();
  await rm(dir, { recursive: true, force: true });
});

const add = (...steps: LibraryStep[]): Promise<string> => {
  const entry: Entry = { version: 1, name: "Sales", kind: "action", description: "", params: [], needsUser: false, steps };
  return library.add(entry);
};
const until = (check: () => boolean): Promise<void> => vi.waitFor(() => { expect(check()).toBe(true); }, { interval: 5, timeout: 4000 });
async function lastRun(id: string) {
  const item = (await library.list()).find((one) => one.id === id);
  return item !== undefined && "lastRun" in item ? item.lastRun : null;
}

it("replays with no provider and no agent process, and keeps only the result", async () => {
  expect(agent.ready()).toBe(false);
  const id = await add(OPEN, READ);
  const before = await library.get(id);
  const result = await agent.run(id, {});
  expect(result).toMatchObject({ status: "passed", reads: { page: "Sales: 12" } });
  expect(await lastRun(id)).toEqual(result);
  expect(await library.get(id)).toEqual(before);
  expect(agent.state()).toMatchObject({ running: false, error: null, conversation: null });
  expect(await files.list()).toEqual([]);
  expect([links, released]).toEqual([0, 1]);
});

it("asks with the same card, and answers reach it", async () => {
  const id = await add(OPEN, SEND);
  const result = agent.run(id, {});
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval).toMatchObject({ reason: "write", action: "Click", site: SHOP });
  expect(done).toEqual([`open ${SHOP}/`]);
  await agent.answer(agent.state().approval?.id ?? "", "no", null);
  expect(await result).toMatchObject({ status: "refused", step: 2 });
  expect(done).toEqual([`open ${SHOP}/`]);
});

it("one at a time, a task or a replay", async () => {
  await settings.saveProvider({ provider: "anthropic", model: "", region: null, baseUrl: null }, { apiKey: "sk-secret" });
  const id = await add(OPEN, SEND);
  const first = agent.run(id, {});
  await expect(agent.run(id, {})).rejects.toThrow("already running");
  await expect(agent.ask("Do it", null)).rejects.toThrow("already running");
  agent.stop();
  expect((await first).status).toBe("failed");
  await agent.ask("Do it", null);
  await expect(agent.run(id, {})).rejects.toThrow("already running");
  expect(links).toBe(1);
});

it("a stop is final, and what comes next waits for the action under way", async () => {
  holdsClick = true;
  const id = await add(OPEN, SEND, READ);
  const first = agent.run(id, {});
  await until(() => agent.state().approval !== null);
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
  await until(() => land !== null);
  agent.stop();
  expect(agent.state().running).toBe(false);
  const other = await add(OPEN);
  const second = agent.run(other, {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(done).toEqual([`open ${SHOP}/`]);
  land?.();
  expect(await first).toMatchObject({ status: "failed", step: 2, reads: {} });
  expect(await lastRun(id)).toMatchObject({ status: "failed" });
  expect((await second).status).toBe("passed");
  expect(done).toEqual([`open ${SHOP}/`, "click", `open ${SHOP}/`]);
  expect(released).toBe(2);
});

it("the user in the tab of the replay pauses it", async () => {
  const id = await add(OPEN, SEND);
  const result = agent.run(id, {});
  await until(() => agent.state().approval !== null);
  agent.userActed(99);
  expect(agent.state().paused).toBe(false);
  agent.userActed(7);
  expect(agent.state().paused).toBe(true);
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(done).toEqual([`open ${SHOP}/`]);
  agent.resume();
  expect((await result).status).toBe("passed");
});

it("deleting the conversation shown does not stop a replay", async () => {
  await settings.saveProvider({ provider: "anthropic", model: "", region: null, baseUrl: null }, { apiKey: "sk-secret" });
  await agent.ask("Do it", null);
  agent.stop();
  await agent.flush();
  const result = agent.run(await add(OPEN), {});
  await agent.deleteConversation(agent.state().conversation?.id ?? "");
  expect(agent.state()).toMatchObject({ conversation: null, running: true });
  expect((await result).status).toBe("passed");
});

it("an unknown result of a replay is known to the agent, and the other way round", async () => {
  await settings.saveProvider({ provider: "anthropic", model: "", region: null, baseUrl: null }, { apiKey: "sk-secret" });
  const id = await add(OPEN, SEND);
  isLost = true;
  const first = agent.run(id, {});
  await until(() => agent.state().approval !== null);
  await agent.answer(agent.state().approval?.id ?? "", "always", null);
  expect((await first).reason).toContain("may have been done");
  const doubted = "Click again: it may already have been done, check first";

  await agent.ask("Send it", null);
  const start = sent.find((message) => message.type === "start");
  const call = (callId: string, name: ToolName, args: Record<string, unknown>): void => {
    tell({ type: "tool-call", runId: start?.runId ?? "", callId, name, args });
  };
  call("1", "open_url", { url: `${SHOP}/` });
  call("2", "snapshot", {});
  call("3", "click", { ref: "e1" });
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval?.action).toBe(doubted);
  agent.stop();
  const second = agent.run(id, {});
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval?.action).toBe(doubted);
  agent.stop();
  await second;
});

it("an entry that is gone, broken or changed by hand into something else is not run", async () => {
  await expect(agent.run("00000000-0000-4000-8000-000000000001", {})).rejects.toThrow("no longer exists");
  await expect(agent.run("../agent/settings", {})).rejects.toThrow("not a library id");
  const id = await add(OPEN);
  const file = join(dir, "library", `${id}.json`);
  const text = await readFile(file, "utf8");
  for (const [from, to] of [[`${SHOP}/`, "file:///etc/passwd"], ['"open"', '"eval"'], ['"version": 1', '"version": 2']] as const) {
    await writeFile(file, text.replace(from, to));
    await expect(agent.run(id, {})).rejects.toThrow("entry");
    expect(agent.state().running).toBe(false);
  }
  expect(done).toEqual([]);
});

it("a result that cannot be kept is given all the same, with the reason", async () => {
  const id = await add(OPEN);
  const file = join(dir, "library", "runs", `${id}.json`);
  await mkdir(join(dir, "library", "runs"), { recursive: true });
  await writeFile(file, "{");
  expect((await agent.run(id, {})).status).toBe("passed");
  expect(agent.state().error).toContain("could not be saved");
  expect(await readFile(file, "utf8")).toBe("{");
});

it("does not run when the accounts to protect cannot be read", async () => {
  await writeFile(join(dir, "agent", "settings.json"), "{").catch(async () => {
    await mkdir(join(dir, "agent"), { recursive: true });
    await writeFile(join(dir, "agent", "settings.json"), "{");
  });
  await settings.load();
  await expect(agent.run(await add(OPEN), {})).rejects.toThrow("could not be read");
  expect(done).toEqual([]);
});
