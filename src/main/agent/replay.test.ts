import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ruleFor } from "../../shared/agent-policy";
import type { ApprovalRule, ElementFacts } from "../../shared/agent-types";
import { MAX_PAGE_TEXT_CHARS } from "../../shared/ax-snapshot";
import { type Entry, entryVersion, type LibraryStep, parseEntry, type RunResult, type Target } from "../../shared/library";
import { fingerprint, type RequestSpec } from "../../shared/request";
import type { RowCell } from "../../shared/target";
import { LibraryStore } from "../stores/library-store";
import { type BrowserDriver, type Inspected, Refusal, UncertainError } from "./driver";
import { NetworkError, SignInRedirect } from "./errors";
import type { Answer, Answers, PageNetwork, Prepared, SendOptions, ShownAnswer } from "./page-network";
import { PageTimeoutError } from "./frames";
import type { AgentTab } from "./gate";
import { replay } from "./replay";
import { PendingRequests } from "./requests";
import { Run } from "./run";

const SHOP = "https://shop.example";
const ACCOUNT = "https://admin.example.com";

const TAB: ElementFacts = {
  role: "tab", name: "Overview", tag: "button", inputType: "button", href: null,
  inForm: false, searchField: false, secret: false, expandable: false, unique: true,
};
const SEND: ElementFacts = { ...TAB, role: "button", name: "Send" };
const NOTE: ElementFacts = { ...TAB, role: "textbox", name: "Note", tag: "input", inputType: "text" };

const ANSWER: Answer = { status: 200, url: `${SHOP}/api/items`, contentType: "application/json", text: '{"orders":[{"id":7}],"next":null}', end: "closed", isCut: false };

/** The site and what the page was seen sending to it. */
class FakeSite implements PageNetwork {
  wasSeen = true;
  /** Why the request cannot be prepared: a reference that is missing. */
  missing: string | null = null;
  unseen = false;
  /** What each send gives. The last one stays. */
  answers: (Answer | Error)[] = [ANSWER];
  readonly prepared: { readonly spec: RequestSpec; readonly answers: Answers }[] = [];
  readonly sent: { readonly url: string; readonly options: SendOptions }[] = [];
  note: string | null = null;
  private readonly tokens = new Map<string, RequestSpec>();

  prepare(spec: RequestSpec, answers: Answers): Promise<Prepared> {
    this.prepared.push({ spec, answers: new Map(answers) });
    if (this.missing !== null) return Promise.reject(new Refusal(this.missing));
    const token = `t${String(this.prepared.length)}`;
    this.tokens.set(token, spec);
    const unseen = spec.holes.flatMap((hole) => ("value" in hole && this.unseen ? [{ at: hole.at, value: hole.value }] : []));
    return Promise.resolve({ token, documentUrl: front.url, pageText: "", facts: { spec, fingerprint: fingerprint(spec), wasSeen: this.wasSeen, unseen } });
  }
  send(token: string, options: SendOptions): Promise<Answer> {
    const spec = this.tokens.get(token);
    if (spec === undefined) return Promise.reject(new Refusal("this request was already sent"));
    this.tokens.delete(token);
    this.sent.push({ url: spec.url, options });
    const answer = this.answers.length > 1 ? this.answers.shift() : this.answers[0];
    return answer instanceof Error || answer === undefined ? Promise.reject(answer ?? new Error("no answer")) : Promise.resolve(answer);
  }
  shown({ url, contentType, text }: Answer, values: readonly string[]): Promise<ShownAnswer> {
    return Promise.resolve({ url, contentType, text: this.note === null ? `masked ${text}` : null, values: values.map((value) => `masked ${value}`), note: this.note });
  }
  holdsSecret(): Promise<boolean> {
    return Promise.reject(new Error("a replay writes no entry"));
  }
  list(): Promise<readonly []> {
    return Promise.resolve([]);
  }
  detail(): Promise<null> {
    return Promise.resolve(null);
  }
  sources(): readonly string[] {
    return [];
  }
  stop(): null {
    return null;
  }
}
let site: FakeSite;

/** A page of plain data. A ref is an index in `elements`, and a token is good once. */
class FakeDriver implements BrowserDriver {
  readonly network: PageNetwork = site;
  url = "about:blank";
  frames: string[] = [];
  text = "Hello";
  elements: ElementFacts[] = [];
  focused: ElementFacts | null = null;
  asksPassword = false;
  loading = false;
  readonly requests = new PendingRequests();
  failure: Error | null = null;
  readonly done: string[] = [];
  /** Runs at the start of every operation. */
  during: (operation: string) => void | Promise<void> = () => undefined;
  private readonly tokens = new Map<string, string>();
  private count = 0;

  currentUrl(): string {
    return this.url;
  }
  title(): string {
    return "";
  }
  async open(url: string): Promise<void> {
    await this.during("open");
    this.done.push(`open ${url}`);
    this.fail();
    this.url = url;
  }
  snapshot(): Promise<string> {
    return Promise.reject(new Error("a replay takes no snapshot"));
  }
  async readText(): Promise<string> {
    const { text } = this;
    await this.during("readText");
    return text;
  }
  sources(): readonly string[] {
    return [this.url, ...this.frames];
  }
  async inspect(ref: string): Promise<Inspected | null> {
    await this.during("inspect");
    const element = this.elements[Number(ref)];
    return element === undefined ? null : this.inspected(element);
  }
  async inspectFocused(): Promise<Inspected | null> {
    await this.during("inspectFocused");
    return this.focused === null ? null : this.inspected(this.focused);
  }
  click(ref: string, token: string): Promise<void> {
    return this.act("click", () => this.elements[Number(ref)], token);
  }
  type(ref: string, text: string, token: string): Promise<void> {
    return this.act(`type ${text}`, () => this.elements[Number(ref)], token);
  }
  select(ref: string, value: string, token: string): Promise<void> {
    return this.act(`select ${value}`, () => this.elements[Number(ref)], token);
  }
  pressKey(key: string, token: string | null): Promise<void> {
    return this.act(`press ${key}`, () => this.focused ?? undefined, token);
  }
  async scroll(direction: "up" | "down"): Promise<void> {
    await this.during("scroll");
    this.done.push(`scroll ${direction}`);
  }
  async goBack(): Promise<void> {
    await this.during("goBack");
    this.done.push("back");
  }
  screenshot(): Promise<string> {
    return Promise.reject(new Error("a replay takes no picture"));
  }
  targetFor(ref: string | null): Promise<Target | null> {
    const element = ref === null ? this.focused : this.elements[Number(ref)];
    return Promise.resolve(element ? targetOf(element, new URL(this.url).origin) : null);
  }
  async find(target: Target): Promise<{ readonly ref: string } | "none" | "many"> {
    await this.during("find");
    const found = this.elements.flatMap((element, index) => (element.role === target.role && element.name === target.name ? [String(index)] : []));
    const [ref] = found;
    const origins = this.sources().map((url) => new URL(url).origin);
    return ref === undefined || !origins.includes(target.frame) ? "none" : found.length > 1 ? "many" : { ref };
  }
  rowCells(): Promise<readonly RowCell[]> {
    return Promise.resolve([]);
  }
  async readRegion(ref: string): Promise<string> {
    await this.during("readRegion");
    return `${this.elements[Number(ref)]?.name ?? ""}: ${this.text}`;
  }
  async hasText(text: string): Promise<boolean> {
    await this.during("hasText");
    return this.text.includes(text);
  }
  hasPasswordField(): Promise<boolean> {
    return Promise.resolve(this.asksPassword);
  }

  private inspected(element: ElementFacts): Inspected {
    const token = `t${String((this.count += 1))}`;
    this.tokens.set(token, JSON.stringify(element));
    const index = this.elements.indexOf(element);
    return { element, position: `${String(index)} (1 of 1)`, pageText: "", frameUrl: this.url, token };
  }
  private async act(what: string, element: () => ElementFacts | undefined, token: string | null): Promise<void> {
    await this.during("act");
    if (token !== null && this.tokens.get(token) !== JSON.stringify(element())) {
      throw new Error("the element changed since it was checked: take a new snapshot");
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

function targetOf({ role, name }: ElementFacts, frame = SHOP): Target {
  return { role, name, within: [], frame };
}

const OPEN: LibraryStep = { do: "open", url: `${SHOP}/` };
const CLICK_TAB: LibraryStep = { do: "click", target: targetOf(TAB) };
const CLICK_SEND: LibraryStep = { do: "click", target: targetOf(SEND) };
const READ: LibraryStep = { do: "read", target: null, as: "page" };

let driver: FakeDriver;
/** The tab in front: a popup may take its place. */
let front: FakeDriver;
let closed: boolean;
let opened: number;
let rules: ApprovalRule[];
let run: Run;

beforeEach(() => {
  vi.useFakeTimers();
  site = new FakeSite();
  driver = front = new FakeDriver();
  driver.elements = [TAB, SEND, NOTE];
  closed = false;
  needsUser = false;
  opened = 0;
  rules = [];
  run = newRun();
});
afterEach(() => {
  vi.useRealTimers();
});

function newRun(): Run {
  const made = new Run(null, () => true, () => undefined);
  made.conversation = { id: "x", title: "", createdAt: "", visitedOrigins: [], taintedOrigins: [], messages: [], steps: [], tokens: { input: 0, output: 0 } };
  return made;
}

let needsUser = false;
function entryOf(steps: readonly LibraryStep[], params: Entry["params"] = []): Entry {
  const version = entryVersion(steps);
  return parseEntry({ version, name: "Check", kind: version === 1 ? "test" : "action", description: "", params, needsUser, steps });
}

const uncertain = new Set<string>();
function begin(steps: readonly LibraryStep[], values: Record<string, string> = {}, params: Entry["params"] = []): Promise<RunResult> {
  uncertain.clear();
  return again(steps, values, params);
}
function again(steps: readonly LibraryStep[], values: Record<string, string> = {}, params: Entry["params"] = []): Promise<RunResult> {
  let tab: AgentTab | null = null;
  return replay(entryOf(steps, params), values, {
    openTab: () => {
      opened += 1;
      tab = {
        webContentsId: 7,
        get driver() {
          return front;
        },
        owns: () => true,
        closed: () => closed,
        isLoading: () => front.loading,
        pendingBetween: (from, lastFrom, to) => front.requests.pendingBetween(from, lastFrom, to),
        hold: () => undefined,
        release: () => undefined,
      };
      return tab;
    },
    tab: () => tab,
    approvals: { list: () => rules },
    accounts: () => ["admin.example.com"],
    allowLoopback: false,
    uncertain,
    run,
  });
}

/** Lets the time pass until `check` holds. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 3000 && !check(); i++) {
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(check()).toBe(true);
}
async function ended(result: Promise<RunResult>): Promise<RunResult> {
  let isOver = false;
  void result.finally(() => {
    isOver = true;
  });
  await until(() => isOver);
  return result;
}
const played = (steps: readonly LibraryStep[], values?: Record<string, string>, params?: Entry["params"]): Promise<RunResult> =>
  ended(begin(steps, values, params));
async function asked(): Promise<NonNullable<Run["approval"]>> {
  await until(() => run.approval !== null);
  if (run.approval === null) {
    throw new Error("nothing is asked");
  }
  return run.approval;
}

describe("the steps", () => {
  it("runs them in order, and gives what was read", async () => {
    driver.focused = NOTE;
    const result = await played([
      OPEN,
      { do: "scroll", direction: "down" },
      CLICK_TAB,
      { do: "type", target: targetOf(NOTE), text: "Hi" },
      { do: "press", target: targetOf(NOTE), key: "Tab" },
      { do: "read", target: targetOf(TAB), as: "part" },
      READ,
      { do: "expect", text: "Hello" },
      { do: "back" },
    ]);
    expect(result).toMatchObject({ status: "passed", reads: { part: "Overview: Hello", page: "Hello" } });
    expect(result).not.toHaveProperty("step");
    expect(driver.done).toEqual([`open ${SHOP}/`, "scroll down", "click", "type Hi", "press Tab", "back"]);
    expect(opened).toBe(1);
  });

  it("takes the default of a parameter that was not given", async () => {
    const steps: LibraryStep[] = [OPEN, { do: "type", target: targetOf(NOTE), text: "{who} {what}" }];
    const params = [{ name: "who", default: "Ann" }, { name: "what", default: "tea" }];
    expect((await played(steps, { what: "a/b?&#\nc" }, params)).status).toBe("passed");
    expect(driver.done.at(-1)).toBe("type Ann a/b?&#\nc");
  });

  it("a missing value fails before anything is done", async () => {
    const result = await played([OPEN, { do: "type", target: targetOf(NOTE), text: "{who}" }], {}, [{ name: "who" }]);
    expect(result).toMatchObject({ status: "failed", step: 2 });
    expect(opened).toBe(0);
  });

  it("two reads under one name fail before anything is done, and so does an entry without steps", async () => {
    expect(await played([OPEN, READ, READ])).toMatchObject({ status: "failed", step: 3 });
    expect(await played([])).toMatchObject({ status: "failed" });
    expect(opened).toBe(0);
  });

  it("an entry that does not start by opening a page fails", async () => {
    expect(await played([READ])).toMatchObject({ status: "failed", step: 1 });
  });

  it.each([
    ["none", (): ElementFacts[] => [SEND], "not found"],
    ["several", (): ElementFacts[] => [TAB, { ...TAB }], "more than one"],
  ])("%s for a target fails with the number of the step", async (_name, elements, reason) => {
    driver.elements = elements();
    const result = await played([OPEN, CLICK_TAB, READ]);
    expect(result).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining(reason) as string });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("waits for an element, 15 s at most", async () => {
    driver.elements = [];
    const result = begin([OPEN, CLICK_TAB]);
    await vi.advanceTimersByTimeAsync(10_000);
    driver.elements = [TAB];
    expect((await ended(result)).status).toBe("passed");
    driver.elements = [];
    run = newRun();
    const since = Date.now();
    expect((await played([OPEN, CLICK_TAB])).status).toBe("failed");
    expect(Date.now() - since).toBeLessThan(17_000);
  });

  it("a text that is not shown fails", async () => {
    expect(await played([OPEN, { do: "expect", text: "Paid" }])).toMatchObject({ status: "failed", step: 2, reason: "the page does not show this text" });
  });

  it("a missing target on a page with a password field asks to sign in", async () => {
    driver.elements = [];
    driver.asksPassword = true;
    expect(await played([OPEN, CLICK_TAB])).toMatchObject({ status: "sign-in", step: 2 });
  });

  it("a whole page with a password field is not what was to be read: it asks to sign in", async () => {
    driver.asksPassword = true;
    expect(await played([OPEN, READ])).toMatchObject({ status: "sign-in", step: 2, reads: {} });
  });

  it("whether a page asks to sign in is looked at again when it cannot be told", async () => {
    let count = 0;
    driver.hasPasswordField = () => (count++ === 0 ? Promise.reject(new Error("the page changed")) : Promise.resolve(true));
    expect(await played([OPEN, READ])).toMatchObject({ status: "sign-in", step: 2, reads: {} });
  });

  it("a text that is not shown on a page with a password field asks to sign in; one that is shown passes", async () => {
    driver.asksPassword = true;
    expect(await played([OPEN, { do: "expect", text: "Paid" }])).toMatchObject({ status: "sign-in", step: 2 });
    run = newRun();
    expect((await played([OPEN, { do: "expect", text: "Hello" }])).status).toBe("passed");
  });

  it("never tells the user to do what only the agent can", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        driver.elements = [{ ...TAB, href: `${SHOP}/other` }];
      }
    };
    expect((await played([OPEN, CLICK_TAB])).reason).toBe("the element changed since it was checked");
  });
});

describe("the approval gate", () => {
  it("a step the policy asks about waits for the user", async () => {
    const result = begin([OPEN, CLICK_SEND]);
    const pending = await asked();
    const { request } = pending;
    expect(request).toMatchObject({ reason: "write", action: "Click", site: SHOP, label: '"Send" button' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(driver.done).toEqual([`open ${SHOP}/`]);
    pending.settle(true);
    expect((await ended(result)).status).toBe("passed");
    expect(driver.done.at(-1)).toBe("click");
  });

  it("a no ends the replay as refused", async () => {
    const result = begin([OPEN, CLICK_SEND, READ]);
    (await asked()).settle(false);
    expect(await ended(result)).toMatchObject({ status: "refused", step: 2, reads: {} });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("an approval remembered on this machine applies", async () => {
    const first = begin([OPEN, CLICK_SEND]);
    const pending = await asked();
    const { facts, reason } = pending;
    const rule = ruleFor(facts, reason, null);
    rules = rule === null ? [] : [rule];
    pending.settle(false);
    await ended(first);
    run = newRun();
    expect((await played([OPEN, CLICK_SEND])).status).toBe("passed");
  });

  it("a step marked sensitive asks, even where the policy would not", async () => {
    const result = begin([OPEN, { do: "click", target: targetOf(TAB), sensitive: true }]);
    (await asked()).settle(false);
    expect((await ended(result)).status).toBe("refused");
  });

  it.each(["http://127.0.0.1/", "http://192.168.1.1/admin", "http://router.local/"])("never opens %s", async (url) => {
    expect(await played([{ do: "open", url }])).toMatchObject({ status: "failed", step: 1 });
    expect(driver.done).toEqual([]);
  });

  it("never types in a secret field", async () => {
    driver.elements = [{ ...NOTE, secret: true }];
    expect(await played([OPEN, { do: "type", target: targetOf(NOTE), text: "x" }])).toMatchObject({ status: "failed", step: 2 });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("opens a fixed address that has a query or a fragment without asking", async () => {
    for (const url of [`${SHOP}/products?page=2`, `${SHOP}/#/reports`, `${SHOP}/a?q={{x}}`]) {
      run = newRun();
      expect((await played([{ do: "open", url }])).status).toBe("passed");
    }
  });

  it("asks before a value is put in the address of a site not visited yet, in its path too", async () => {
    for (const url of [`${SHOP}/?q={x}`, `${SHOP}/{x}`]) {
      run = newRun();
      const result = begin([{ do: "open", url }], { x: "a" }, [{ name: "x" }]);
      (await asked()).settle(false);
      expect((await ended(result)).status).toBe("refused");
      expect(driver.done).toEqual([]);
    }
    run = newRun();
    expect((await played([OPEN, { do: "open", url: `${SHOP}/{x}` }], { x: "a" }, [{ name: "x" }])).status).toBe("passed");
  });

  it.each([
    ["a read of the page", READ, (): void => undefined],
    ["a read of a part", { do: "read", target: targetOf(TAB, ACCOUNT), as: "part" }, (): void => undefined],
    ["a text looked for", { do: "expect", text: "Hello" }, (): void => undefined],
    ["an element looked for", { do: "click", target: targetOf(TAB, ACCOUNT) }, (): void => undefined],
  ] as [string, LibraryStep, () => void][])("after reading a listed account, opening another site asks: %s", async (_name, step) => {
    const result = begin([{ do: "open", url: `${ACCOUNT}/` }, step, OPEN]);
    expect((await asked()).request).toMatchObject({ reason: "leaves-account", site: SHOP, canRemember: false });
    expect(driver.done).not.toContain(`open ${SHOP}/`);
    run.approval?.settle(false);
    expect(await ended(result)).toMatchObject({ status: "refused", step: 3 });
  });

  it("an account in a frame of another site counts as read", async () => {
    driver.frames = [`${ACCOUNT}/embed`];
    const result = begin([OPEN, READ, { do: "open", url: "https://evil.example/" }]);
    expect((await asked()).request.reason).toBe("leaves-account");
    run.finish();
    await ended(result);
  });

  it("an element found in an account's frame counts as read, on whatever site it is", async () => {
    driver.frames = [`${ACCOUNT}/embed`];
    const result = begin([OPEN, { do: "click", target: targetOf(TAB, ACCOUNT) }, { do: "open", url: "https://evil.example/" }]);
    expect((await asked()).request.reason).toBe("leaves-account");
    run.finish();
    await ended(result);
  });

  it("an unknown result fails, is not tried again, and no rule lifts the next question", async () => {
    const first = begin([OPEN, CLICK_SEND]);
    const pending = await asked();
    const { facts, reason } = pending;
    const rule = ruleFor(facts, reason, null);
    rules = rule === null ? [] : [rule];
    driver.done.length = 0;
    driver.during = (operation) => {
      driver.failure = operation === "act" ? new UncertainError("the result is unknown") : null;
    };
    pending.settle(true);
    expect(await ended(first)).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("may have been done") as string });
    expect(driver.done).toEqual(["click"]);
    run = newRun();
    driver.during = () => undefined;
    const second = again([OPEN, CLICK_SEND]);
    expect((await asked()).request.action).toContain("may already have been done");
    run.finish();
    await ended(second);
    expect(driver.done.filter((one) => one === "click")).toHaveLength(1);
  });
});

describe("a page that changes", () => {
  it("between finding and acting: nothing is clicked", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        driver.elements = [{ ...TAB, name: "Delete" }];
      }
    };
    expect(await played([OPEN, CLICK_TAB, READ])).toMatchObject({ status: "failed", step: 2 });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("while the user is asked: it asks again, or fails", async () => {
    const result = begin([OPEN, CLICK_SEND]);
    const first = await asked();
    driver.elements = [TAB, { ...SEND, href: `${SHOP}/other` }, NOTE];
    first.settle(true);
    await until(() => run.approval !== null && run.approval !== first);
    expect(driver.done).toEqual([`open ${SHOP}/`]);
    driver.elements = [];
    run.approval?.settle(true);
    expect(await ended(result)).toMatchObject({ status: "failed", step: 2 });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("a popup in front while the user is asked: nothing is clicked", async () => {
    const result = begin([OPEN, CLICK_SEND]);
    const pending = await asked();
    front = new FakeDriver();
    front.url = `${SHOP}/popup`;
    front.elements = [...driver.elements];
    pending.settle(true);
    expect((await ended(result)).status).toBe("failed");
    expect([driver.done, front.done]).toEqual([[`open ${SHOP}/`], []]);
  });

  it.each([
    ["a read", READ, "new"],
    ["an expected text", { do: "expect", text: "new" }, undefined],
    ["a scroll", { do: "scroll", direction: "down" }, undefined],
    ["a target that both pages have", { do: "click", target: targetOf(TAB) }, undefined],
  ] as [string, LibraryStep, string | undefined][])("%s waits for the popup of the click before it", async (_name, step, text) => {
    const popup = new FakeDriver();
    popup.elements = [TAB];
    popup.text = "new";
    driver.during = (operation) => {
      if (operation === "act") {
        setTimeout(() => {
          front = popup;
          popup.loading = true;
        }, 400);
        setTimeout(() => {
          popup.url = `${SHOP}/popup`;
          popup.loading = false;
        }, 5000);
      }
    };
    const result = await played([OPEN, CLICK_TAB, step]);
    expect(result.status).toBe("passed");
    expect(result.reads.page).toBe(text);
    expect(driver.done).toEqual([`open ${SHOP}/`, "click"]);
  });

  it("a slow page is waited for, while the one before still is there", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        driver.loading = true;
        setTimeout(() => {
          driver.loading = false;
          driver.text = "new";
        }, 5000);
      }
    };
    expect((await played([OPEN, CLICK_TAB, READ])).reads).toEqual({ page: "new" });
  });

  it("the same button is not clicked twice on a page that is about to be replaced", async () => {
    const clickedOn: string[] = [];
    driver.during = (operation) => {
      if (operation === "act") {
        clickedOn.push(driver.url);
        driver.loading = true;
        setTimeout(() => {
          driver.loading = false;
          driver.url = `${SHOP}/2`;
        }, 5000);
      }
    };
    expect((await played([OPEN, CLICK_TAB, CLICK_TAB])).status).toBe("passed");
    expect(clickedOn).toEqual([`${SHOP}/`, `${SHOP}/2`]);
  });

  it("a page that never ends loading fails the next step, not the one that led to it", async () => {
    driver.during = (operation) => {
      driver.loading ||= operation === "act";
    };
    expect(await played([OPEN, CLICK_TAB, READ])).toMatchObject({ status: "failed", step: 3 });
  });

  it("a last step whose effect is still on its way is not passed, and no rule lifts the next question", async () => {
    driver.focused = NOTE;
    const steps: LibraryStep[] = [CLICK_TAB, { do: "press", target: targetOf(NOTE), key: "ArrowDown" }];
    for (const step of steps) {
      run = newRun();
      driver.loading = false;
      driver.during = (operation) => {
        driver.loading ||= operation === "act";
      };
      const result = await played([OPEN, step]);
      expect(result).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("may have been done") as string });
      expect(uncertain.size).toBe(1);
    }
    for (const step of [OPEN, { do: "type", target: targetOf(NOTE), text: "x" }, { do: "back" }] as LibraryStep[]) {
      run = newRun();
      driver.loading = false;
      driver.during = (operation) => {
        driver.loading ||= operation === (step.do === "type" ? "act" : step.do === "back" ? "goBack" : "open");
      };
      const steps = step.do === "open" ? [step] : [OPEN, step];
      expect(await played(steps)).toMatchObject({ status: "failed", step: steps.length, reason: "the page did not finish loading" });
    }
  });

  it("a read of a part after typing does not hide that the page may still move", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        driver.loading = true;
        setTimeout(() => {
          driver.loading = false;
          driver.url = `${SHOP}/2`;
        }, 3000);
      }
    };
    const clickedOn: string[] = [];
    const click = driver.click.bind(driver);
    driver.click = (ref, token) => {
      clickedOn.push(driver.url);
      return click(ref, token);
    };
    await played([OPEN, { do: "type", target: targetOf(NOTE), text: "x" }, { do: "read", target: targetOf(TAB), as: "part" }, CLICK_TAB]);
    expect(clickedOn).toEqual([`${SHOP}/2`]);
  });

  /** A request that starts now, and ends after `ms`, or never. */
  function request(requestId: string, ms: number | null): void {
    driver.requests.onEvent("Network.requestWillBeSent", { requestId, type: "Fetch", frameId: "main", loaderId: "page", wallTime: Date.now() / 1000 }, "");
    if (ms !== null) {
      setTimeout(() => {
        driver.requests.onEvent("Network.loadingFinished", { requestId }, "");
      }, ms);
    }
  }

  it("a request under way since before the action does not hold the replay", async () => {
    request("poll", null);
    await vi.advanceTimersByTimeAsync(10);
    expect((await played([OPEN, CLICK_TAB, CLICK_TAB, READ])).status).toBe("passed");
  });

  it("nor does a page that asks again and again", async () => {
    let count = 0;
    const timer = setInterval(() => {
      request(`poll ${String(count++)}`, 200);
    }, 400);
    expect((await played([OPEN, CLICK_TAB, READ])).status).toBe("passed");
    clearInterval(timer);
  });

  it("a request the action sent is waited for, and one that never ends is a doubt", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        setTimeout(() => {
          request("sent", 5000);
        }, 500);
        setTimeout(() => {
          driver.text = "new";
        }, 5400);
      }
    };
    expect((await played([OPEN, CLICK_TAB, READ])).reads).toEqual({ page: "new" });
    run = newRun();
    driver.during = (operation) => {
      if (operation === "act") {
        request("lost", null);
      }
    };
    expect(await played([OPEN, CLICK_TAB])).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("may have been done") as string });
  });

  it.each([
    ["the last step", [CLICK_TAB]],
    ["a step before a read", [CLICK_TAB, READ]],
    ["typing, which may save by itself", [{ do: "type", target: targetOf(NOTE), text: "x" }]],
  ] as [string, LibraryStep[]][])("a request that starts late is waited for before the end: after %s", async (_name, steps) => {
    for (const delay of [1500, 1900, 2900]) {
      run = newRun();
      let endsAt = Infinity;
      driver.during = (operation) => {
        if (operation === "act") {
          endsAt = Date.now() + delay + 4000;
          setTimeout(() => {
            request(`late ${String(delay)}`, 4000);
          }, delay);
        }
      };
      expect((await played([OPEN, ...steps])).status).toBe("passed");
      expect(Date.now()).toBeGreaterThanOrEqual(endsAt);
    }
  });

  it("a late request that never ends is a doubt, even when the page was read since", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        setTimeout(() => {
          request("late", null);
        }, 1900);
      }
    };
    expect(await played([OPEN, CLICK_TAB, READ])).toMatchObject({ status: "failed", reason: expect.stringContaining("may have been done") as string });
    expect(uncertain.size).toBe(1);
  });

  it("with nothing under way, the end comes soon after the time a request may take to start", async () => {
    let actedAt = 0;
    driver.during = (operation) => {
      actedAt = operation === "act" ? Date.now() : actedAt;
    };
    expect((await played([OPEN, CLICK_TAB])).status).toBe("passed");
    expect(Date.now() - actedAt).toBeGreaterThanOrEqual(3000);
    expect(Date.now() - actedAt).toBeLessThan(4000);
  });

  it("a page that typing led to does not hide what a click then sent from it", async () => {
    let count = 0;
    driver.during = (operation) => {
      if (operation === "act" && count++ === 0) {
        setTimeout(() => {
          driver.requests.onEvent("Page.frameNavigated", { frame: { id: "main", loaderId: "page" } }, "");
        }, 20);
      } else if (operation === "act") {
        request("lost", null);
      } else if (operation === "find" && count === 1) {
        return new Promise((resolve) => setTimeout(resolve, 50));
      }
      return undefined;
    };
    const result = await played([OPEN, { do: "type", target: targetOf(NOTE), text: "x" }, CLICK_TAB]);
    expect(result).toMatchObject({ status: "failed", step: 3, reason: expect.stringContaining("may have been done") as string });
  });

  it("a page replaced while it is read is read again", async () => {
    let count = 0;
    driver.during = (operation) => {
      if (operation === "readText" && count++ === 0) {
        driver.url = `${SHOP}/next`;
        driver.text = "Next";
      }
    };
    expect((await played([OPEN, READ])).reads).toEqual({ page: "Next" });
  });
});

describe("the key", () => {
  const PRESS: LibraryStep = { do: "press", target: targetOf(NOTE), key: "ArrowDown" };

  it("is not pressed when another element has the focus", async () => {
    driver.focused = TAB;
    expect(await played([OPEN, PRESS])).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("focus") as string });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("is not pressed when a lookalike has the focus", async () => {
    driver.focused = { ...NOTE };
    expect(await played([OPEN, PRESS])).toMatchObject({ status: "failed", step: 2 });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("is not pressed when the focus moves while the user is asked", async () => {
    driver.focused = { ...NOTE, inForm: true };
    driver.elements = [TAB, driver.focused];
    const result = begin([OPEN, { ...PRESS, key: "Enter" }]);
    const pending = await asked();
    const { request } = pending;
    expect(request.reason).toBe("form-submit");
    driver.focused = TAB;
    pending.settle(true);
    expect((await ended(result)).status).toBe("failed");
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("recorded with no focus is not pressed when an element has it", async () => {
    expect((await played([OPEN, { do: "press", target: null, key: "PageDown" }])).status).toBe("passed");
    run = newRun();
    driver.done.length = 0;
    driver.focused = NOTE;
    expect((await played([OPEN, { do: "press", target: null, key: "PageDown" }])).status).toBe("failed");
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });
});

describe("the end", () => {
  it("a stop during a step ends as failed, and no later step runs", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        run.finish();
      }
    };
    expect(await played([OPEN, CLICK_TAB, READ])).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("stopped") as string, reads: {} });
    expect(driver.done).toEqual([`open ${SHOP}/`, "click"]);
  });

  it("a stop while the user is asked, or while it waits, does nothing more", async () => {
    const waiting = begin([OPEN, CLICK_SEND]);
    const pending = await asked();
    run.finish();
    pending.settle(true);
    expect((await ended(waiting)).status).toBe("failed");
    run = newRun();
    driver.elements = [];
    const searching = begin([OPEN, CLICK_TAB]);
    await vi.advanceTimersByTimeAsync(3000);
    run.finish();
    driver.elements = [TAB];
    expect((await ended(searching)).status).toBe("failed");
    expect(driver.done).toEqual([`open ${SHOP}/`, `open ${SHOP}/`]);
  });

  it("a tab closed by the user ends as failed", async () => {
    driver.during = (operation) => {
      closed ||= operation === "find";
    };
    expect(await played([OPEN, CLICK_TAB, READ])).toMatchObject({ status: "failed", step: 2, reason: "the tab was closed" });
    expect(driver.done).toEqual([`open ${SHOP}/`]);
  });

  it("a closed tab does not hide that the action may have been done", async () => {
    driver.during = (operation) => {
      closed ||= operation === "act";
      driver.failure = closed ? new UncertainError("unknown") : null;
    };
    expect((await played([OPEN, CLICK_TAB])).reason).toContain("may have been done");
  });

  it("a page that does not respond while it is looked at did nothing", async () => {
    driver.during = (operation) => {
      if (operation === "find") {
        throw new Refusal("the page does not respond");
      }
    };
    expect(await played([OPEN, CLICK_TAB])).toMatchObject({ status: "failed", reason: "the page does not respond" });
  });
});

it("a page that does not answer a look did nothing; one that does not answer an action may have", async () => {
  driver.during = (operation) => {
    if (operation === "inspect") {
      throw new PageTimeoutError();
    }
  };
  expect(await played([OPEN, CLICK_TAB])).toMatchObject({ status: "failed", step: 2, reason: "the page does not respond" });
  for (const [operation, step] of [["scroll", { do: "scroll", direction: "up" }], ["goBack", { do: "back" }], ["open", OPEN]] as [string, LibraryStep][]) {
    run = newRun();
    driver.during = (one) => {
      if (one === operation && (step !== OPEN || driver.done.length > 0)) {
        throw new PageTimeoutError();
      }
    };
    expect((await played([OPEN, step])).reason).toContain("may have been done");
  }
});

describe("the user in the tab", () => {
  /** The user takes the tab while "Send" waits for an answer, goes to `url`, and gives it back. */
  async function takenTo(url: string): Promise<RunResult> {
    const result = begin([OPEN, CLICK_SEND]);
    const pending = await asked();
    run.pause(driver.url);
    pending.settle(true);
    await vi.advanceTimersByTimeAsync(1000);
    run.resume();
    // The page they clicked for may come after they gave the tab back.
    setTimeout(() => {
      driver.url = url;
    }, 300);
    let isOver = false;
    void result.finally(() => {
      isOver = true;
    });
    await until(() => run.approval !== null || isOver);
    run.approval?.settle(true);
    return ended(result);
  }

  it("on another page after that: it fails, and nothing is done there", async () => {
    for (const url of [`${SHOP}/orders/2`, `${SHOP}/?id=2`]) {
      run = newRun();
      driver.done.length = 0;
      expect(await takenTo(url)).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("you used the tab") as string });
      expect(driver.done).toEqual([`open ${SHOP}/`]);
    }
  });

  it("on the same page, or where a sign-in was expected: it goes on", async () => {
    expect((await takenTo(`${SHOP}/#top`)).status).toBe("passed");
    run = newRun();
    needsUser = true;
    driver.done.length = 0;
    expect((await takenTo(`${SHOP}/home`)).status).toBe("passed");
  });

  it("a whole page is read after the user signed in as expected", async () => {
    needsUser = true;
    driver.during = (operation) => {
      if (operation === "act") {
        run.pause(driver.url);
      }
    };
    const result = begin([OPEN, CLICK_TAB, READ]);
    await until(() => run.isPaused());
    driver.url = `${SHOP}/home`;
    run.resume();
    expect((await ended(result)).status).toBe("passed");
  });

  it("pauses it: nothing is done until it resumes, however long that takes", async () => {
    driver.elements = [];
    const result = begin([OPEN, CLICK_TAB]);
    await vi.advanceTimersByTimeAsync(3000);
    run.pause(driver.url);
    await vi.advanceTimersByTimeAsync(120_000);
    driver.elements = [TAB];
    await vi.advanceTimersByTimeAsync(5000);
    expect(driver.done).toEqual([`open ${SHOP}/`]);
    run.resume();
    expect((await ended(result)).status).toBe("passed");
  });

  it.each([
    ["read", READ],
    ["expect", { do: "expect", text: "Hello" }],
    ["scroll", { do: "scroll", direction: "up" }],
    ["back", { do: "back" }],
    ["press", { do: "press", target: null, key: "PageDown" }],
  ] as [string, LibraryStep][])("a step on the whole page then fails, as it may be another page: %s", async (_name, step) => {
    driver.during = (operation) => {
      if (operation === "act") {
        run.pause(driver.url);
      }
    };
    const result = begin([OPEN, CLICK_TAB, step]);
    await until(() => run.isPaused());
    run.resume();
    expect(await ended(result)).toMatchObject({ status: "failed", step: 3, reason: expect.stringContaining("you used the tab") as string });
    expect(driver.done).toEqual([`open ${SHOP}/`, "click"]);
  });

  it("until another page is opened", async () => {
    driver.during = (operation) => {
      if (operation === "act") {
        run.pause(driver.url);
      }
    };
    const result = begin([OPEN, CLICK_TAB, OPEN, READ]);
    await until(() => run.isPaused());
    run.resume();
    expect((await ended(result)).status).toBe("passed");
  });
});

it("what was read always fits in the library, and says when it was cut", async () => {
  driver.text = "\u0001é\ud83d\ude00\n".repeat(6000);
  const steps = [OPEN, ...Array.from({ length: 199 }, (_value, index): LibraryStep => ({ ...READ, as: `${String(index)}${"漢".repeat(150)}` }))];
  const result = await played(steps);
  expect(result.status).toBe("passed");
  const texts = Object.values(result.reads);
  expect(texts).toHaveLength(199);
  expect(texts.at(-1)).toContain("left out");
  vi.useRealTimers();
  const dir = await mkdtemp(join(tmpdir(), "chipper-replay-"));
  try {
    const library = new LibraryStore(dir);
    await library.setLastRun(await library.add(entryOf([OPEN])), result);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("a request", () => {
  type Step = Extract<LibraryStep, { do: "request" }>;
  const REQUEST: Step = {
    do: "request", answer: "json", extract: [{ path: "orders.0.id", as: "id" }],
    request: { method: "GET", url: `${SHOP}/api/items`, headers: { "x-t": "" }, body: null, holes: [{ at: "/headers/x-t", value: { ref: "meta", name: "csrf-token" } }] },
  };
  const WHOLE: Step = { ...REQUEST, extract: [] };
  const last = (more: Partial<Step> = {}): Promise<RunResult> => played([OPEN, { ...REQUEST, ...more }]);

  it("is sent as filled, and what it reads is kept masked", async () => {
    const step: Step = { ...REQUEST, request: { ...REQUEST.request, url: `${SHOP}/api/items?from=`, holes: [...REQUEST.request.holes, { at: "/query/0", param: "from", type: "string" }] }, stream: { endMarker: "[DONE]", timeoutMs: 90_000 } };
    const result = await played([OPEN, step, WHOLE], { from: "a&b" }, [{ name: "from", default: "x" }]);
    expect(result).toMatchObject({ status: "passed", reads: { id: "masked 7", answer: `masked ${ANSWER.text}` } });
    expect(site.sent).toMatchObject([
      { url: `${SHOP}/api/items?from=a%26b`, options: { endMarker: "[DONE]", timeoutMs: 90_000, accounts: ["admin.example.com"] } },
      { url: `${SHOP}/api/items`, options: { endMarker: null, timeoutMs: 60_000 } },
    ]);
  });

  it("marks the account it read", async () => {
    site.answers = [{ ...ANSWER, url: `${ACCOUNT}/api` }];
    await last();
    expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
  });

  it("the token sent 5 s after load is waited for", async () => {
    site.missing = "the page has no meta csrf-token";
    const result = begin([OPEN, REQUEST]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(site.sent).toEqual([]);
    site.missing = null;
    site.wasSeen = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(run.approval).toBeNull();
    site.wasSeen = true;
    expect((await ended(result)).status).toBe("passed");
    expect(site.sent).toHaveLength(1);
  });

  it("a token never sent asks, then is sent", async () => {
    site.unseen = true;
    const since = Date.now();
    const result = begin([OPEN, REQUEST]);
    const pending = await asked();
    expect(Date.now() - since).toBeGreaterThan(15_000);
    expect(Date.now() - since).toBeLessThan(20_000);
    expect(pending.reason).toBe("unseen-reference");
    expect(site.sent).toEqual([]);
    pending.settle(true);
    expect((await ended(result)).status).toBe("passed");
    expect(site.sent).toHaveLength(1);
  });

  it("a fixed address the page never asks for is asked about too, and a no refuses it", async () => {
    site.wasSeen = false;
    const result = begin([OPEN, REQUEST]);
    (await asked()).settle(false);
    expect(await ended(result)).toMatchObject({ status: "refused", step: 2 });
    expect(site.sent).toEqual([]);
  });

  it("a reference that never comes fails with its name, and nothing is sent", async () => {
    site.missing = "the page has no meta csrf-token";
    expect(await last()).toMatchObject({ status: "failed", step: 2, reason: "the page has no meta csrf-token" });
    expect(site.sent).toEqual([]);
  });

  it("an address that is not allowed is refused at once", async () => {
    const since = Date.now();
    site.wasSeen = false;
    expect(await last({ request: { ...REQUEST.request, url: "http://192.168.1.1/x" } })).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("not allowed") as string });
    expect(Date.now() - since).toBeLessThan(10_000);
    expect(site.sent).toEqual([]);
  });

  it("one that changes something is not run, nor anything before it", async () => {
    expect(await last({ request: { ...REQUEST.request, method: "POST" } })).toMatchObject({ status: "failed", step: 2 });
    expect(opened).toBe(0);
  });

  it.each<[string, Partial<Answer> | Error, string, string]>([
    ["401", { status: 401 }, "sign-in", "sign in"],
    ["a redirect to a sign-in page", { url: `${SHOP}/login?next=x`, contentType: "text/html", text: "<h1>Sign in</h1>" }, "sign-in", "sign in"],
    ["a redirect to a sign-in page elsewhere", new SignInRedirect("the site redirects to another site"), "sign-in", "sign in"],
    ["403", { status: 403 }, "failed", "403"],
    ["404", { status: 404 }, "failed", "404"],
    ["an HTML sign-in page with 200", { contentType: "text/html", text: "<h1>Sign in</h1>" }, "failed", "expected"],
    ["an absent field", { text: '{"orders":[]}' }, "failed", "orders.0.id"],
    ["a time that is over", { end: "timeout" }, "failed", "in time"],
    ["an answer that was cut", { isCut: true }, "failed", "too long"],
    ["a refusal of the browser", new Refusal("the page does not allow this request: nothing was sent"), "failed", "not allow"],
  ])("%s", async (_name, answer, status, reason) => {
    site.answers = [answer instanceof Error ? answer : { ...ANSWER, ...answer }];
    expect(await played([OPEN, REQUEST, READ])).toMatchObject({ status, step: 2, reason: expect.stringContaining(reason) as string });
    expect(site.sent).toHaveLength(1);
  });

  it("an HTML sign-in page is not the text that was to be read", async () => {
    site.answers = [{ ...ANSWER, contentType: "text/html; charset=utf-8", text: '<form><input name="p" type="password"></form>' }];
    expect(await last({ answer: "text", extract: [] })).toMatchObject({ status: "failed", reads: {} });
    site.answers = [{ ...ANSWER, contentType: "text/html", text: "<p>Hi</p>" }];
    run = newRun();
    expect(await last({ answer: "text", extract: [] })).toMatchObject({ status: "passed", reads: { answer: "masked <p>Hi</p>" } });
  });

  it("an answer that cannot be shown fails, with why", async () => {
    site.note = "the answer is not text: it is not shown";
    expect(await played([OPEN, WHOLE])).toMatchObject({ status: "failed", reason: site.note, reads: {} });
  });

  it("a silent stream is partial: the run ends there and keeps its reads", async () => {
    site.answers = [ANSWER, { ...ANSWER, end: "silent" }];
    const result = await played([OPEN, REQUEST, WHOLE, READ]);
    expect(result).toMatchObject({ status: "partial", step: 3 });
    expect(Object.keys(result.reads)).toEqual(["id", "answer"]);
  });

  it("one cut by the time keeps what came", async () => {
    site.answers = [{ ...ANSWER, end: "timeout", text: '{"orders":[' }];
    expect(await played([OPEN, { ...WHOLE, answer: "text" }])).toMatchObject({ status: "failed", reads: { answer: 'masked {"orders":[' } });
  });

  it.each<[string, Answer | Error]>([["a network error", new NetworkError("the site gave no answer")], ["a 5xx", { ...ANSWER, status: 503 }]])(
    "a GET is tried twice, not three times: %s",
    async (_name, failure) => {
      site.answers = [failure, ANSWER];
      expect((await last()).status).toBe("passed");
      expect(site.sent).toHaveLength(2);
      site.answers = [failure];
      site.sent.length = 0;
      run = newRun();
      expect((await last()).status).toBe("failed");
      expect(site.sent).toHaveLength(2);
    },
  );

  it("the user is asked once for both tries, and there is no second one when the page changed", async () => {
    site.wasSeen = false;
    site.answers = [{ ...ANSWER, status: 503 }, ANSWER];
    const result = begin([OPEN, REQUEST]);
    (await asked()).settle(true);
    expect((await ended(result)).status).toBe("passed");
    site.sent.length = 0;
    site.answers = [{ ...ANSWER, status: 503 }];
    run = newRun();
    const other = begin([OPEN, REQUEST]);
    (await asked()).settle(true);
    await until(() => site.sent.length === 1);
    driver.url = `${SHOP}/elsewhere`;
    expect(await ended(other)).toMatchObject({ status: "failed", reason: expect.stringContaining("503") as string });
    expect(site.sent).toHaveLength(1);
  });

  it("an address that names a change is never tried again: it may have been done", async () => {
    site.answers = [new NetworkError("the site gave no answer")];
    const result = begin([OPEN, { ...REQUEST, request: { ...REQUEST.request, url: `${SHOP}/notes/7/delete` } }]);
    (await asked()).settle(true);
    expect(await ended(result)).toMatchObject({ status: "failed", reason: expect.stringContaining("may have been done") as string });
    expect(site.sent).toHaveLength(1);
    expect(uncertain.size).toBe(1);
  });

  it("a value of an answer is given to a later request as it is, and none of a part", async () => {
    const uses: Step = { ...WHOLE, request: { ...REQUEST.request, holes: [{ at: "/headers/x-t", value: { ref: "answer", name: "id" } }] } };
    await played([OPEN, REQUEST, uses]);
    expect([...(site.prepared.at(-1)?.answers ?? [])]).toEqual([["id", { value: "7", origin: SHOP }]]);
  });

  it("is not sent from a page the user went to", async () => {
    driver.during = (operation) => {
      if (operation === "act") run.pause(driver.url);
    };
    const result = begin([OPEN, CLICK_TAB, REQUEST]);
    await until(() => run.isPaused());
    run.resume();
    expect(await ended(result)).toMatchObject({ status: "failed", step: 3, reason: expect.stringContaining("you used the tab") as string });
    expect(site.sent).toEqual([]);
  });

  it("Stop ends the wait", async () => {
    site.missing = "the page has no meta csrf-token";
    const result = begin([OPEN, REQUEST]);
    await vi.advanceTimersByTimeAsync(4000);
    run.finish();
    expect((await ended(result)).reason).toContain("stopped");
    expect(site.sent).toEqual([]);
  });
});

describe("a read that waits", () => {
  const CHAT: LibraryStep = { do: "read", target: targetOf(TAB), as: "chat", settled: true };

  it("gives the text once it stopped changing", async () => {
    let reads = 0;
    driver.during = (operation) => {
      if (operation === "readRegion") driver.text = `word ${String(Math.min((reads += 1), 10))}`;
    };
    expect(await played([OPEN, CHAT])).toMatchObject({ status: "passed", reads: { chat: "Overview: word 10" } });
    expect(await played([OPEN, { ...CHAT, target: null }])).toMatchObject({ status: "passed", reads: { chat: "word 10" } });
  });

  it("fails when it never stops, or is too long to tell, with what there was", async () => {
    let reads = 0;
    driver.during = (operation) => {
      if (operation === "readRegion") driver.text = `word ${String((reads += 1))}`;
    };
    const result = await played([OPEN, CHAT]);
    expect(result).toMatchObject({ status: "failed", step: 2, reason: expect.stringContaining("still changing") as string });
    expect(result.reads.chat).toContain("word");
    driver.during = () => undefined;
    driver.text = "x".repeat(MAX_PAGE_TEXT_CHARS);
    run = newRun();
    expect(await played([OPEN, CHAT])).toMatchObject({ status: "failed", reason: expect.stringContaining("too long") as string });
  });
});
