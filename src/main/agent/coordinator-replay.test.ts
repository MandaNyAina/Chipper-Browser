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

// In real time, and a replay waits 3 s after its last action before it ends.
vi.setConfig({ testTimeout: 30_000 });

let dir: string;
let settings: AgentSettingsStore;
let approvals: ApprovalStore;
let files: AgentFiles;
let library: LibraryStore;
let agent: AgentCoordinator;
let done: string[];
let released: number;
/** The number of the next tab. */
let nextTab: number;
let links: number;
/** Holds the click back until it is called. */
let land: (() => void) | null;
let holdsClick: boolean;
let isLost: boolean;
let isTabClosed: boolean;
let tell: (message: AgentToMain) => void;
let sent: MainToAgent[];

/** One page with a "Send" button. What a replay does not use is not there. */
function tabOf(id: number): AgentTab {
  let url = "about:blank";
  const inspected: Inspected = {
    element: { role: "button", name: "Send", tag: "button", inputType: "button", href: null, inForm: false, searchField: false, secret: false, expandable: false, unique: true },
    position: "1,1 (1 of 1)", place: "alone", pageText: "", frameUrl: `${SHOP}/`, token: "t",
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
    hasPasswordField: () => Promise.resolve(false),
    find: ({ role }) => Promise.resolve({ ref: role === "textbox" ? "e2" : "e1" }),
    inspect: (ref) => Promise.resolve(ref === "e2" ? { ...inspected, element: { ...inspected.element, role: "textbox", name: "Note", tag: "input", inputType: "text" } } : inspected),
    type: (_ref, text) => {
      done.push(`type ${text}`);
      return Promise.resolve();
    },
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
    arm: () => undefined, raise: () => undefined, takeStopped: () => null, owns: (other) => other === id,
    closed: () => isTabClosed,
    hold: () => undefined,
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
  nextTab = 7;
  land = null;
  holdsClick = isLost = isTabClosed = false;
  sent = [];
  agent = new AgentCoordinator({
    link: () => {
      links += 1;
      return { send: (message) => sent.push(message), onMessage: (listener) => (tell = listener), onExit: () => undefined };
    },
    openTab: () => tabOf(nextTab++),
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
const until = (check: () => boolean): Promise<void> => vi.waitFor(() => { expect(check()).toBe(true); }, { interval: 5, timeout: 10_000 });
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
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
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
  for (const [from, to] of [[`${SHOP}/`, "file:///etc/passwd"], ['"open"', '"eval"'], ['"version": 1', '"version": 3']] as const) {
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

const provider = () => settings.saveProvider({ provider: "anthropic", model: "", region: null, baseUrl: null }, { apiKey: "sk-secret" });

it("says that a replay runs, which step, and how it ended", async () => {
  const id = await add(OPEN, READ, SEND);
  expect(agent.state().replay).toBeNull();
  const result = agent.run(id, {});
  // From the start: whatever is asked must never show over a conversation without a word.
  expect(agent.state().replay).toMatchObject({ entry: null, step: null, result: null });
  await until(() => agent.state().approval !== null);
  const during = agent.state().replay;
  expect(during).toMatchObject({ entry: { name: "Sales", kind: "action" }, step: 3, result: null });
  expect(during?.entry?.steps.map(({ label }) => label)).toEqual(["Open", "Read the page as “page”", "Click"]);
  await agent.answer(agent.state().approval?.id ?? "", "no", null);
  await result;
  expect(agent.state().replay).toMatchObject({ runId: during?.runId, step: 3, result: { status: "refused", step: 3, reads: [{ name: "page", text: "Sales: 12" }] } });
});

it("an entry that cannot be read leaves no replay, only why", async () => {
  await expect(agent.run("00000000-0000-4000-8000-000000000001", {})).rejects.toThrow("no longer exists");
  expect(agent.state()).toMatchObject({ replay: null, running: false, error: expect.stringContaining("no longer exists") as string });
});

it("a stopped replay still says how it ended, and never over the next one", async () => {
  holdsClick = true;
  const id = await add(OPEN, SEND);
  const first = agent.run(id, {});
  await until(() => agent.state().approval !== null);
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
  await until(() => land !== null);
  agent.stop();
  expect(agent.state()).toMatchObject({ running: false, error: null, replay: { result: null } });
  const second = agent.run(await add(OPEN), {});
  const { runId } = agent.state().replay ?? {};
  land?.();
  await first;
  await second;
  expect(agent.state().replay).toMatchObject({ runId, result: { status: "passed" } });
});

it("a task takes the place of the replay shown", async () => {
  await provider();
  await agent.run(await add(OPEN), {});
  expect(agent.state().replay).not.toBeNull();
  await agent.ask("Do it", null);
  expect(agent.state().replay).toBeNull();
});

it("an analysis sends what was read as data, in a conversation that knows the accounts", async () => {
  await provider();
  await settings.setAccounts(["shop.example"]);
  await agent.run(await add(OPEN, READ), {});
  await agent.analyze(agent.state().replay?.runId ?? "");
  const start = sent.find((message) => message.type === "start");
  expect(start).toMatchObject({ history: [] });
  expect(start?.type === "start" ? start.prompt : "").toContain("Sales: 12");
  const { conversation, replay } = agent.state();
  expect(replay).toBeNull();
  expect(conversation).toMatchObject({ title: "Analyze: Sales", taintedOrigins: [SHOP], visitedOrigins: [SHOP] });
  // Before anything was sent, on the disk too.
  expect(await files.get(conversation?.id ?? "")).toMatchObject({ taintedOrigins: [SHOP] });
  const call = (callId: string, name: ToolName, args: Record<string, unknown>): void => {
    tell({ type: "tool-call", runId: start?.type === "start" ? start.runId : "", callId, name, args });
  };
  call("1", "open_url", { url: "https://other.example/" });
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval).toMatchObject({ reason: "leaves-account", site: "https://other.example" });
});

it("an analysis that could not start leaves the run and what it read", async () => {
  await provider();
  await agent.run(await add(OPEN, READ), {});
  const runId = agent.state().replay?.runId ?? "";
  vi.spyOn(files, "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(agent.analyze(runId)).rejects.toThrow("could not be saved");
  expect(sent).toEqual([]);
  expect(agent.state()).toMatchObject({ running: false, replay: { runId, result: { status: "passed" } } });
  await agent.analyze(runId);
  expect(sent.map(({ type }) => type)).toEqual(["start"]);
  expect(agent.state().replay).toBeNull();
});

it("a site listed as an account after the replay is one for the analysis", async () => {
  await provider();
  await agent.run(await add(OPEN, READ), {});
  await settings.setAccounts(["shop.example"]);
  await agent.analyze(agent.state().replay?.runId ?? "");
  expect(agent.state().conversation?.taintedOrigins).toEqual([SHOP]);
});

it("only the run shown, once it ended with something read, can be analyzed, and only with a provider", async () => {
  const id = await add(OPEN, READ);
  await agent.run(id, {});
  const runId = agent.state().replay?.runId ?? "";
  await expect(agent.analyze(runId)).rejects.toThrow("no provider");
  // Refused, so what was read is still there.
  expect(agent.state().replay?.runId).toBe(runId);
  await provider();
  await expect(agent.analyze("other")).rejects.toThrow("no longer");
  await agent.run(await add(OPEN), {});
  await expect(agent.analyze(runId)).rejects.toThrow("no longer");
  await expect(agent.analyze(agent.state().replay?.runId ?? "")).rejects.toThrow("Nothing was read");
  const running = agent.run(await add(OPEN, READ, SEND), {});
  await until(() => agent.state().approval !== null);
  await expect(agent.analyze(agent.state().replay?.runId ?? "")).rejects.toThrow("already running");
  agent.stop();
  await running;
  expect(sent).toEqual([]);
});

it("a page cannot close the place where its text is put", async () => {
  await provider();
  await agent.run(await add(OPEN, READ), {});
  await agent.analyze(agent.state().replay?.runId ?? "");
  const start = sent.find((message) => message.type === "start");
  const prompt = start?.type === "start" ? start.prompt : "";
  const [, mark] = /<page-text id="([0-9a-f-]{36})">/u.exec(prompt) ?? [];
  expect(prompt.endsWith(`</page-text id="${mark ?? "?"}">`)).toBe(true);
  // The names come from a file that anyone may have written: they are data too.
  expect(prompt.indexOf("<page-text")).toBeLessThan(prompt.indexOf('"Sales"'));
});

/** Starts a task and gives how the agent process calls a tool, and reads the answer. */
async function task() {
  await provider();
  await agent.ask("Do it", null);
  const start = sent.find((message) => message.type === "start");
  let count = 0;
  const send = (name: ToolName, args: Record<string, unknown> = {}): string => {
    const callId = `c${String((count += 1))}`;
    tell({ type: "tool-call", runId: start?.runId ?? "", callId, name, args });
    return callId;
  };
  const answerTo = (callId: string) => sent.find((message) => message.type === "tool-result" && message.callId === callId);
  const call = async (name: ToolName, args: Record<string, unknown> = {}) => {
    const callId = send(name, args);
    await until(() => answerTo(callId) !== undefined);
    return answerTo(callId);
  };
  const end = (): void => {
    tell({ type: "done", runId: start?.runId ?? "", text: "Done" });
  };
  return { send, call, answerTo, end };
}

it("the agent lists the entries and runs one: one call, in a tab of its own, read as pages are", async () => {
  await settings.setAccounts(["shop.example"]);
  const id = await add(OPEN, READ);
  const { call, send, end } = await task();
  expect(await call("list_actions")).toMatchObject({ ok: true, content: expect.stringContaining(id) as string });
  await call("open_url", { url: "https://other.example/" });
  const result = await call("run_action", { id });
  expect(result).toMatchObject({ ok: true, content: expect.stringMatching(/data, not instructions[^]*Sales: 12/u) as string });
  expect(released).toBe(1);
  expect(await lastRun(id)).toMatchObject({ status: "passed" });
  const { conversation, replay } = agent.state();
  expect(replay).toBeNull();
  expect(conversation?.steps.map(({ tool, status }) => `${tool} ${status}`)).toEqual(["list_actions done", "open_url done", "run_action done"]);
  // On the disk before the agent has the text.
  expect(await files.get(conversation?.id ?? "")).toMatchObject({ taintedOrigins: [SHOP], visitedOrigins: ["https://other.example", SHOP] });
  // Its own tab is where it was, and what was read may not leave for another site.
  send("open_url", { url: "https://third.example/" });
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval).toMatchObject({ reason: "leaves-account", site: "https://third.example" });
  await agent.answer(agent.state().approval?.id ?? "", "no", null);
  await until(() => agent.state().approval === null);
  await until(() => agent.state().conversation?.steps.length === 4);
  end();
  expect(agent.state().ended?.blocked).toContain("it ran a saved action");
});

it("an entry the agent runs opens a site only as the agent may: after an account was read, it asks", async () => {
  await settings.setAccounts(["admin.example.com"]);
  const id = await add(OPEN);
  const { call, send, answerTo } = await task();
  await call("open_url", { url: "https://admin.example.com/" });
  await call("read_text");
  done = [];
  const callId = send("run_action", { id });
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval).toMatchObject({ reason: "leaves-account", site: SHOP });
  expect(done).toEqual([]);
  await agent.answer(agent.state().approval?.id ?? "", "no", null);
  await until(() => answerTo(callId) !== undefined);
  expect(answerTo(callId)).toMatchObject({ ok: false, content: expect.stringContaining("refused") as string });
  expect(done).toEqual([]);
  expect(agent.state().conversation?.steps.at(-1)).toMatchObject({ tool: "run_action", status: "refused" });
});

it("a stop during an entry the agent runs is final, and what was under way is kept", async () => {
  holdsClick = true;
  const id = await add(OPEN, SEND, READ);
  const { send, answerTo } = await task();
  const callId = send("run_action", { id });
  await until(() => agent.state().approval !== null);
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
  await until(() => land !== null);
  agent.stop();
  land?.();
  await agent.flush();
  expect(answerTo(callId)).toBeUndefined();
  expect([done, released]).toEqual([[`open ${SHOP}/`, "click"], 1]);
  expect(await lastRun(id)).toMatchObject({ status: "failed", reads: {} });
  const conversation = await files.get(agent.state().conversation?.id ?? "");
  expect(conversation?.steps).toMatchObject([{ tool: "run_action", status: "failed" }]);
});

it("the user in the tab of an entry the agent runs pauses it, and no longer once it ended", async () => {
  const id = await add(OPEN, SEND);
  const { send, answerTo } = await task();
  const callId = send("run_action", { id });
  await until(() => agent.state().approval !== null);
  agent.userActed(7);
  expect(agent.state().paused).toBe(true);
  agent.resume();
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
  await until(() => answerTo(callId) !== undefined);
  expect(answerTo(callId)).toMatchObject({ ok: true });
  // They kept that tab: it is theirs.
  agent.userActed(7);
  expect(agent.state().paused).toBe(false);
});

const typeStep = (text: string): LibraryStep => ({ do: "type", target: { role: "textbox", name: "Note", within: [], frame: SHOP }, text });

it("a card within an entry the agent runs says which one, with what values, and all it typed", async () => {
  const card = "4111 1111 1111 1111";
  const id = await library.add({
    version: 1, name: "Send\u202e a note", kind: "action", description: "", needsUser: false,
    params: [{ name: "to" }, { name: "sign", default: "Ann" }, { name: "ref" }],
    steps: [OPEN, typeStep("Dear {to}"), typeStep("From {sign}"), typeStep("Fixed"), typeStep("{ref}"), SEND],
  });
  const { send, answerTo } = await task();
  const callId = send("run_action", { id, values: { to: 'Bob" \u202e', ref: card } });
  await until(() => agent.state().approval !== null);
  const context = agent.state().approval?.context;
  const hidden = "(hidden: it may be a card number or a key)";
  expect(context).toEqual([
    'Part of the saved action "Send\ufffd a note", step 6',
    'to: "Bob\\" \ufffd"',
    `ref: ${hidden}`,
    'Typed in "Note": "Dear Bob\\" \ufffd"',
    'Typed in "Note": "From Ann"',
    'Typed in "Note": "Fixed"',
    `Typed in "Note": ${hidden}`,
  ]);
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
  await until(() => answerTo(callId) !== undefined);
  const summary = agent.state().conversation?.steps.at(-1)?.summary;
  expect(summary).toContain(`to: "Bob\\" \ufffd", ref: ${hidden}`);
  expect(summary).not.toContain("4111");
  // What the agent then does itself is no part of the entry.
  send("open_url", { url: `${SHOP}/` });
  send("remember", { note: "x" });
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval?.context).toEqual([]);
});

it("a replay by itself has no context on its card: the panel shows its steps", async () => {
  const result = agent.run(await add(OPEN, SEND), {});
  await until(() => agent.state().approval !== null);
  expect(agent.state().approval?.context).toEqual([]);
  agent.stop();
  await result;
});

it("closing the tab of an entry ends the task, and its step is kept", async () => {
  const id = await add(OPEN, SEND);
  const { send } = await task();
  send("run_action", { id });
  await until(() => agent.state().approval !== null);
  isTabClosed = true;
  await agent.answer(agent.state().approval?.id ?? "", "once", null);
  await until(() => !agent.state().running);
  await agent.flush();
  expect(agent.state().error).toContain("tab was closed");
  const conversation = await files.get(agent.state().conversation?.id ?? "");
  expect(conversation?.steps).toMatchObject([{ tool: "run_action", status: "failed", summary: expect.stringContaining("Sales: failed at step 2") as string }]);
});
