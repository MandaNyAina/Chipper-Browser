/**
 * Replays a library entry in a tab, without a model.
 *
 * The file may come from another machine and have been changed by hand, and it runs in the accounts
 * the user is signed in to. So each action goes through the same {@link Gate} as the agent's, on an
 * element that must be found alone, and at the least doubt about the page the replay fails. Nothing
 * is ever tried twice, but for a request that only reads.
 */

import { MAX_PAGE_TEXT_CHARS } from "../../shared/ax-snapshot";
import { type Entry, fill, type LibraryStep, isFixed, putsValueInPath, readNames, type RunResult, type Target } from "../../shared/library";
import { shownText } from "../../shared/target";
import { type BrowserDriver, type Inspected, mayHaveHappened, Refusal, UncertainError } from "./driver";
import { type AgentTab, forbiddenText, Gate, type GateDeps, loadFailure, messageOf, RefusedError, type RunControl, StoppedError, TabClosedError } from "./gate";
import type { Action, Look } from "./look";
import { RequestReplay } from "./replay-request";
import { Clock, PartialError, SignInError, UsedError } from "./replay-wait";
import { readUntilStill, SETTLE_MS } from "./settled";

export interface ReplayDeps extends GateDeps {
  /** Its conversation says which sites were visited, and which accounts were read. */
  readonly run: RunControl;
  /** Actions of earlier replays with an unknown result: the user is told when asked again. */
  readonly uncertain?: Set<string>;
  /** The value of a test account, by its name. Absent: there is none. */
  account?(name: string): string | undefined;
  /** Opens the tab that `tab` gives from then on. */
  openTab(): AgentTab;
  /** A step begins, from 1. */
  onStep?(step: number): void;
  /** A text was typed or chosen, in the element of that name. */
  onInput?(kind: "type" | "select", name: string, text: string): void;
}

type StepOf<T extends LibraryStep["do"]> = Extract<LibraryStep, { do: T }>;

interface Found {
  readonly driver: BrowserDriver;
  readonly ref: string;
}

/** What an action sends, it sends within this time after it. Later requests are the page's own. */
const FOLLOW_MS = 3000;
/** The page is taken for settled when nothing moved or was under way for this long: a click may lead somewhere late. */
const QUIET_MS = 1000;
const POLL_MS = 100;
/** Longest look before checking again which tab is in front. */
const LOOK_MS = 2000;
/** Of all that was read, as JSON. With the rest of the result, a file of 256 KiB must hold it. */
const MAX_READS_BYTES = 240 * 1024;
const CUT = "\n(The rest was left out: the result is too long to be kept.)";

const CHANGED = "the page changed while it was looked at";
const LOADING = "the page did not finish loading";
const NOT_FOUND = "its element was not found on the page";
const SEVERAL = "more than one element of the page fits: none was chosen";
const NOT_SHOWN = "the page does not show this text";
const NO_FOCUS = "its element does not have the focus: the key was not pressed";
const OTHER_FOCUS = "an element has the focus, and none had it when this was recorded: the key was not pressed";
const USED = "you used the tab, and this may not be the page that was recorded";
const UNCERTAIN = "it may have been done, but the result is unknown: check the site before you run it again";
const STOPPED = "the replay was stopped. An action already under way may still have gone through: check the site";
const STILL_CHANGING = `the text was still changing, or the site still answering, after ${String(SETTLE_MS / 1000)} seconds`;
const UNCHANGED = "the text did not change after what was done before it: it may not be the answer";
const TOO_LONG = "the text is too long to tell whether it stopped changing";
const SIGN_IN = "the site asks to sign in";
const UNANSWERED = "nobody answered before the program stopped waiting: nothing was done at this step";

const DENIED = {
  "secret-field": "a password or card field is never filled by a replay",
} as const;

const ACTIONS: ReadonlySet<LibraryStep["do"]> = new Set(["click", "type", "select", "press"]);

/** The last action before a step on the same page, whose effect a read there waits for. */
function actionBefore(steps: readonly LibraryStep[], at: number): number | null {
  const last = steps.slice(0, at).findLastIndex((step) => ACTIONS.has(step.do) || step.do === "open" || step.do === "back");
  return last !== -1 && ACTIONS.has(steps[last]?.do ?? "open") ? last : null;
}

/** Settles once the entry ended, one way or another. Never rejects. The tab is left to the caller. */
export function replay(entry: Entry, values: Readonly<Record<string, string>>, deps: ReplayDeps): Promise<RunResult> {
  return new Replay(entry, deps).play(values);
}

class Replay {
  private readonly gate: Gate;
  private readonly run: RunControl;
  private readonly reads = new Map<string, string>();
  private clock = new Clock();
  private last: LibraryStep["do"] | null = null;
  /** The page was not seen settled since the last thing done to it. */
  private mayMove = false;
  /** When the first and the last thing were done since the page was last settled, and when the last one ended. */
  private actedAt = 0;
  private lastActedAt = 0;
  private endedAt = 0;
  /** That last thing, when it may have sent something. Kept once the page settled: a request may start later. */
  private sent: Look | null = null;
  /** How many of `run.takeovers` there were when the latest page was opened. */
  private takeovers = 0;
  /** How many of them were seen to leave the same page. */
  private checked = 0;
  private readonly requests: RequestReplay;
  /** What each read that waits would have given before the action it comes after. */
  private readonly before = new Map<LibraryStep, string | null | undefined>();

  constructor(
    private readonly entry: Entry,
    private readonly deps: ReplayDeps,
  ) {
    this.run = deps.run;
    this.gate = new Gate(deps, deps.run, deps.uncertain);
    this.requests = new RequestReplay({
      gate: this.gate,
      run: this.run,
      checkPage: async () => {
        await this.checkTakeover();
        this.throwIfUsed();
      },
      read: (name, text) => this.reads.set(name, text),
    });
  }

  async play(values: Readonly<Record<string, string>>): Promise<RunResult> {
    let index = 0;
    try {
      if (this.entry.steps.length === 0) {
        throw new Error("there is nothing to run");
      }
      // All of them first: a missing value must not stop the work half way.
      const ready: { readonly step: LibraryStep; readonly template: LibraryStep }[] = [];
      const all = this.valuesWith(values);
      const names = new Set<string>();
      for (const [at, template] of this.entry.steps.entries()) {
        index = at;
        if (template.do === "read" && names.size === names.add(template.as).size) {
          throw new Error("another step reads under the same name");
        }
        ready.push({ step: fill(template, all), template });
      }
      const readsAs = readNames(this.entry.steps);
      for (const [at, { step, template }] of ready.entries()) {
        index = at;
        const isAction = ACTIONS.has(step.do);
        const waiting = ready.flatMap(({ step: one }, next) => (isAction && one.do === "read" && one.settled === true && actionBefore(this.entry.steps, next) === at ? [one] : []));
        this.deps.onStep?.(at + 1);
        await this.take(step, template, readsAs[at]?.[0] ?? "", waiting);
      }
      // The tab closes next, which would take back what the last step has just sent.
      this.clock = new Clock();
      if (!(await this.settle(this.clock, this.endedAt + FOLLOW_MS))) {
        throw this.sent === null ? new Error(LOADING) : new UncertainError(LOADING);
      }
      await this.gate.followStopped();
      this.run.throwIfOver();
      return this.result({ status: "passed" });
    } catch (error) {
      return this.result({ ...this.endOf(error), ...(index < this.entry.steps.length ? { step: index + 1 } : {}) });
    }
  }

  private valuesWith(values: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    return Object.fromEntries(
      this.entry.params.flatMap(({ name, default: usual }) => {
        const value = Object.hasOwn(values, name) ? values[name] : usual;
        return value === undefined ? [] : [[name, value]];
      }),
    );
  }

  /** `name`: what the step reads under, when it is one thing. `waiting`: the reads that wait for what it does. */
  private async take(step: LibraryStep, template: LibraryStep, name: string, waiting: readonly StepOf<"read">[]): Promise<void> {
    this.run.throwIfOver();
    this.clock = new Clock();
    const aimsAt = "target" in step ? step.target : null;
    // Typing rarely leads to another page, and a form has many fields.
    if ((this.last !== "type" || aimsAt === null) && !(await this.settle(this.clock, null, step.do === "read" && step.settled === true))) {
      throw new Error(LOADING);
    }
    await this.gate.followStopped();
    for (const read of waiting) {
      this.before.set(read, await this.glance(read.target));
    }
    this.last = step.do;
    await this.perform(step, template, name);
    this.run.throwIfOver();
    this.gate.noteVisit();
  }

  private async perform(step: LibraryStep, template: LibraryStep, name: string): Promise<void> {
    switch (step.do) {
      case "open":
        return this.open(step.url, template.do === "open" ? template.url : step.url);
      case "back":
        await this.run.resumed();
        this.throwIfUsed();
        return this.move(() => this.gate.driver().goBack());
      case "scroll":
        await this.run.resumed();
        this.throwIfUsed();
        return lasting(() => this.gate.driver().scroll(step.direction));
      case "click":
      case "type":
      case "select":
        return this.act(step);
      case "press":
        return step.target === null ? this.pressOnPage(step.key) : this.pressOn(step.target, step.key);
      case "read":
        if (step.settled === true) {
          return this.readStill(step);
        }
        this.reads.set(step.as, await this.readOnce(step.target));
        return;
      case "expect":
        return this.expect(step.text);
      case "request":
        return this.requests.send(step, name);
    }
  }

  private async open(url: string, template: string): Promise<void> {
    const call: Action = { name: "open_url", url };
    const passed = await this.gate.pass(call, unseen, () => {
      const look = this.gate.lookAtAddress(url);
      const { origin } = new URL(url);
      const isNew = !look.facts.visitedOrigins.includes(origin);
      // A fixed address was not composed by anyone now: its query alone is no reason to ask.
      if (isFixed(template)) {
        return Promise.resolve({ ...look, facts: { ...look.facts, visitedOrigins: [...look.facts.visitedOrigins, origin] } });
      }
      // The policy only sees data after the path. A value in the path tells the site as much.
      return Promise.resolve(putsValueInPath(template) && isNew ? this.gate.lookAtAddress(url, { modelFlaggedSensitive: true }) : look);
    });
    const { length: takeovers } = this.run.takeovers;
    const { driver } = this.deps.tab() ?? this.deps.openTab();
    try {
      await this.gate.opening(passed, () =>
        this.move(async () => {
          try {
            await driver.open(url);
          } catch (error) {
            if ((await this.gate.followStopped()) === null) {
              throw error;
            }
          }
        }),
      );
    } catch (error) {
      throw loadFailure(error);
    }
    this.takeovers = this.checked = takeovers;
  }

  private async act(step: StepOf<"click" | "type" | "select">): Promise<void> {
    const account = step.do === "type" && step.account === true ? this.accountValue(step.text) : null;
    const { driver, ref } = await this.find(step.target);
    const look = await this.gate.pass(callOf(step, ref), unseen, async () => {
      await this.checkTakeover();
      this.ensureInFront(driver);
      const inspected = await driver.inspect(ref);
      if (inspected === null) {
        throw new Error(CHANGED);
      }
      return this.gate.lookAt(step.do, driver, inspected, { modelFlaggedSensitive: step.sensitive === true, ...(account === null ? {} : { isAccount: true }) });
    });
    const token = look.inspected?.token ?? "";
    const send = (): Promise<void> => {
      switch (step.do) {
        case "click":
          return driver.click(ref, token);
        case "type":
          return account === null ? driver.type(ref, step.text, token) : driver.type(ref, account, token, true);
        case "select":
          return driver.select(ref, step.value, token);
      }
    };
    await this.moving(step.do === "type" ? null : look, () => this.gate.send(look, send));
    if (step.do !== "click") {
      this.deps.onInput?.(step.do, step.target.name, step.do === "type" ? step.text : step.value);
    }
  }

  private accountValue(name: string): string {
    const value = this.deps.account?.(name);
    if (value === undefined) {
      throw new Error(`no test account value named ${name} was given`);
    }
    return value;
  }

  private async pressOn(target: Target, key: StepOf<"press">["key"]): Promise<void> {
    // The focus may come after the element.
    const { driver, value } = await this.until(
      async (one, ms) => {
        const found = await one.find(target, ms);
        const isFocused = typeof found === "object" && (await focusedAs(one, found.ref, target)) !== null;
        return { done: isFocused, value: found };
      },
      () => [target.frame],
    );
    const { ref } = await this.foundOr(driver, value);
    await this.press(key, driver, async () => {
      const inspected = await focusedAs(driver, ref, target);
      if (inspected === null) {
        throw new Error(NO_FOCUS);
      }
      return inspected;
    });
  }

  /** A key that no element was to get. */
  private async pressOnPage(key: StepOf<"press">["key"]): Promise<void> {
    const driver = this.gate.driver();
    await this.press(key, driver, async () => {
      this.throwIfUsed();
      if ((await driver.inspectFocused()) !== null) {
        throw new Error(OTHER_FOCUS);
      }
      return null;
    });
  }

  private async press(key: StepOf<"press">["key"], driver: BrowserDriver, focused: () => Promise<Inspected | null>): Promise<void> {
    const look = await this.gate.pass({ name: "press_key", key }, unseen, async (): Promise<Look> => {
      await this.checkTakeover();
      this.ensureInFront(driver);
      return this.gate.lookAt("press_key", driver, await focused(), { key });
    });
    await this.moving(look, () => this.gate.send(look, () => driver.pressKey(key, look.inspected?.token ?? null)));
  }

  private readOnce(target: Target | null): Promise<string> {
    return target === null ? this.readPage() : this.readPart(target);
  }

  /** Reads once the text stopped changing. What came is kept even when it did not. */
  private async readStill(step: StepOf<"read">): Promise<void> {
    const { target, as } = step;
    const { last, end } = await readUntilStill(
      async () => {
        this.clock = new Clock(); // Of one read: the text has a time of its own.
        return { text: await this.readOnce(target) };
      },
      (ms) => this.run.sleep(ms),
      { isBusy: () => this.isAnswering(), change: this.before.has(step) ? { before: this.before.get(step) } : null },
    );
    this.reads.set(as, last.text);
    if (end === "changing") {
      if (this.sent !== null && this.isSending()) {
        this.gate.doubt(this.sent);
      }
      throw new Error(STILL_CHANGING);
    }
    if (last.text.length >= MAX_PAGE_TEXT_CHARS) {
      throw new Error(TOO_LONG);
    }
    if (end === "unchanged") {
      throw new PartialError(UNCHANGED);
    }
  }

  /** What a read would give now, without waiting. `null`: its element is not there. `undefined`: it cannot be told. */
  private async glance(target: Target | null): Promise<string | null | undefined> {
    try {
      return await this.gate.undisturbed(() =>
        this.gate.checkedRead(async (driver) => {
          if (target === null) {
            return driver.readText();
          }
          const found = await driver.find(target, 0);
          return typeof found === "object" ? driver.readRegion(found.ref) : found === "none" ? null : undefined;
        }),
      );
    } catch (error) {
      if (error instanceof StoppedError || error instanceof TabClosedError) {
        throw error;
      }
      return undefined;
    }
  }

  private async readPart(target: Target): Promise<string> {
    const { driver, ref } = await this.find(target);
    return this.gate.undisturbed(async () => {
      await this.checkTakeover();
      this.ensureInFront(driver);
      return this.gate.checkedRead(() => driver.readRegion(ref));
    });
  }

  private async readPage(): Promise<string> {
    const { value } = await this.until(async (driver) => {
      this.throwIfUsed();
      const url = driver.currentUrl();
      const text = await driver.readText();
      // Signed out, a site shows its sign-in page at the same address: that is not what was to be read.
      const asksToSignIn = await driver.hasPasswordField();
      const isSame = driver.currentUrl() === url && !this.isLoading();
      return { done: isSame, value: isSame ? { text, asksToSignIn } : null };
    });
    this.throwIfUsed();
    if (value === null) {
      throw new Error(CHANGED);
    }
    if (value.asksToSignIn) {
      throw new SignInError();
    }
    return value.text;
  }

  private async expect(text: string): Promise<void> {
    const { driver: shownBy, value: isShown } = await this.until(async (driver, ms) => {
      this.throwIfUsed();
      const found = await driver.hasText(text, ms, this.run.signal);
      return { done: found, value: found };
    });
    this.throwIfUsed();
    if (!isShown) {
      throw (await this.asksToSignIn(shownBy)) ? new SignInError() : new Error(NOT_SHOWN);
    }
  }

  private async find(target: Target): Promise<Found> {
    const { driver, value } = await this.until(
      async (one, ms) => {
        const found = await one.find(target, ms);
        return { done: typeof found === "object", value: found };
      },
      // Whether an element is there tells something of the account too.
      () => [target.frame],
    );
    return this.foundOr(driver, value);
  }

  private async foundOr(driver: BrowserDriver, found: { readonly ref: string } | "none" | "many"): Promise<Found> {
    if (typeof found === "object") {
      return { driver, ref: found.ref };
    }
    if (found === "none" && (await this.asksToSignIn(driver))) {
      throw new SignInError();
    }
    throw new Error(found === "none" ? NOT_FOUND : SEVERAL);
  }

  /** For a step that failed: when it cannot be told, the failure is reported as it is. */
  private asksToSignIn(driver: BrowserDriver): Promise<boolean> {
    return this.gate.undisturbed(() => driver.hasPasswordField().catch(() => false));
  }

  /**
   * Looks at the tab in front until it is done or the time is over, and gives the last answer. In
   * slices, as a popup may come to the front meanwhile: only an answer from the tab that still is in
   * front counts.
   */
  private async until<T>(
    look: (driver: BrowserDriver, ms: number) => Promise<{ readonly done: boolean; readonly value: T }>,
    sourcesOf?: (driver: BrowserDriver) => readonly string[],
  ): Promise<{ readonly driver: BrowserDriver; readonly value: T }> {
    for (;;) {
      try {
        const { driver, done, value } = await this.gate.undisturbed(async () => {
          await this.checkTakeover();
          return this.clock.count(() =>
            this.gate.checkedRead(async (one) => ({ driver: one, ...(await look(one, Math.min(LOOK_MS, Math.max(this.clock.left, 0)))) }), sourcesOf),
          );
        });
        const isInFront = this.gate.driver() === driver;
        if (isInFront && (done || this.clock.left <= 0)) {
          return { driver, value };
        }
        if (this.clock.left <= 0) {
          throw new Error(CHANGED);
        }
      } catch (error) {
        // Any other error may come from a page that is being replaced.
        if (this.clock.left <= 0 || error instanceof StoppedError || error instanceof TabClosedError || error instanceof Refusal || error instanceof UsedError) {
          throw error;
        }
      }
      await this.pause();
    }
  }

  /** What is done next may lead to another page. `look`: it may also send something. */
  private async moving(look: Look | null, work: () => Promise<void>, since = Date.now()): Promise<void> {
    this.actedAt = this.mayMove ? Math.min(this.actedAt, since) : since;
    this.lastActedAt = since;
    this.mayMove = true;
    this.sent = look;
    await work();
    this.endedAt = Date.now();
  }

  private move(work: () => Promise<void>): Promise<void> {
    return this.moving(null, () => lasting(work));
  }

  /**
   * Waits until the tab has shown the same page for a while, and what was done has no request under
   * way: it may open a popup or another page late, or still be on its way to the site. `false`: the
   * time is over. `until`, for the end: not before then, even when the page was seen settled, as a
   * request may still start. `isAnswering`: a request under way is what the step waits for.
   */
  private async settle(clock = this.clock, until: number | null = null, isAnswering = false): Promise<boolean> {
    if (!this.mayMove && until === null) {
      return true;
    }
    let before = this.gate.driver();
    let url = before.currentUrl();
    let since = Date.now();
    while (Date.now() - since < QUIET_MS || Date.now() <= (until ?? 0)) {
      await this.run.resumed();
      await this.pause(clock);
      const now = this.gate.driver();
      if (now !== before || now.currentUrl() !== url || this.isLoading() || (!isAnswering && this.isSending())) {
        if (clock.left <= 0) {
          if (this.sent !== null) {
            this.gate.doubt(this.sent);
          }
          return false;
        }
        before = now;
        url = now.currentUrl();
        since = Date.now();
      }
    }
    // Where it led is a site visited, as when the agent looks at the page.
    this.gate.noteVisit();
    this.mayMove = false;
    return true;
  }

  private pause(clock = this.clock): Promise<void> {
    return clock.count(() => this.run.sleep(POLL_MS));
  }

  /**
   * After the user gave the tab back: the same names may be on the page of another record. Only an
   * entry that was recorded with the user's help, such as to sign in, goes on from another page.
   */
  private async checkTakeover(): Promise<void> {
    const { takeovers } = this.run;
    for (let takeover = takeovers[this.checked]; takeover !== undefined; takeover = takeovers[this.checked]) {
      const { url, at } = takeover;
      const from = placeOf(url);
      const count = takeovers.length;
      // The page they clicked for may still be on its way.
      await this.moving(this.mayMove ? this.sent : null, () => Promise.resolve(), at);
      if (!(await this.settle(new Clock()))) {
        throw new UsedError(LOADING);
      }
      if (!this.entry.needsUser && (from === null || from !== placeOf(this.gate.driver().currentUrl()))) {
        throw new UsedError(USED);
      }
      this.checked = count;
    }
  }

  private isLoading(): boolean {
    return this.deps.tab()?.isLoading?.() === true;
  }

  /** Whether what was done has a request under way. */
  private isSending(): boolean {
    return this.deps.tab()?.pendingBetween?.(this.actedAt, this.lastActedAt, this.endedAt + FOLLOW_MS) === true;
  }

  /**
   * Whether the text of the page may still be on its way. Unlike for {@link isSending}, what a page that
   * just came asked for counts until its end: that is what fills it.
   */
  private isAnswering(): boolean {
    return this.deps.tab()?.pendingBetween?.(this.actedAt, Infinity, this.endedAt + FOLLOW_MS, true) === true;
  }

  /** Refs and tokens only mean something in their own tab, and the user watches the one in front. */
  private ensureInFront(driver: BrowserDriver): void {
    if (this.gate.driver() !== driver) {
      throw new Error(CHANGED);
    }
  }

  /** A step that names no element cannot tell what the user did to the page. */
  private throwIfUsed(): void {
    if (!this.entry.needsUser && this.run.takeovers.length !== this.takeovers) {
      throw new UsedError(USED);
    }
  }

  private endOf(error: unknown): Pick<RunResult, "status" | "reason"> {
    // First: that the tab is closed or the replay stopped must not hide it.
    if (error instanceof UncertainError) {
      return { status: "failed", reason: UNCERTAIN };
    }
    if (error instanceof StoppedError || this.run.signal.aborted) {
      return { status: "failed", reason: STOPPED };
    }
    if (error instanceof TabClosedError || this.deps.tab()?.closed() === true) {
      return { status: "failed", reason: "the tab was closed" };
    }
    if (error instanceof SignInError) {
      return { status: "sign-in", reason: SIGN_IN };
    }
    if (error instanceof PartialError) {
      return { status: "partial", reason: error.message };
    }
    if (error instanceof RefusedError) {
      return error.denied === null ? { status: "refused", reason: this.run.cancelled === true ? UNANSWERED : "you refused this action" } : { status: "failed", reason: error.denied === "forbidden-target" ? forbiddenText(this.deps.allowLoopback) : DENIED[error.denied] };
    }
    // What the driver tells the agent to do next is not for the user.
    return { status: "failed", reason: messageOf(error).replace(/: (?:take a new snapshot|use open_url)\b.*$/su, "") };
  }

  private result(end: Omit<RunResult, "reads" | "at">): RunResult {
    return { ...end, reads: capped(this.reads), at: new Date().toISOString() };
  }
}


const unseen = (): void => undefined;

/** Does what cannot be taken back. Only here does a page that stops responding leave a doubt. */
async function lasting(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    throw mayHaveHappened(error) ? new UncertainError(messageOf(error)) : error;
  }
}

/** An address without its fragment. */
function placeOf(url: string | null): string | null {
  if (url === null || !URL.canParse(url)) {
    return null;
  }
  const { origin, pathname, search } = new URL(url);
  return origin + pathname + search;
}

function callOf(step: StepOf<"click" | "type" | "select">, ref: string): Action {
  const sensitive = step.sensitive === true;
  switch (step.do) {
    case "click":
      return { name: "click", ref, sensitive };
    case "type":
      return { name: "type", ref, text: step.text, sensitive };
    case "select":
      return { name: "select", ref, value: step.value, sensitive };
  }
}

/** A target without its row, which may be told in several ways. */
function partsOf({ role, name, within, frame }: Target): string {
  return JSON.stringify([role, shownText(name), within.map(shownText), frame]);
}

/**
 * The focused element when it is the one of `ref`, found for `target`; else `null`. A key goes to
 * whatever has the focus, so the two are compared: what they are, and which of its lookalikes each is.
 */
async function focusedAs(driver: BrowserDriver, ref: string, target: Target): Promise<Inspected | null> {
  const described = await driver.targetFor(null);
  if (described === null || partsOf(described) !== partsOf(target)) {
    return null;
  }
  const wanted = await driver.inspect(ref);
  const focused = await driver.inspectFocused();
  const identity = ({ element, position, frameUrl }: Inspected): string => JSON.stringify([element, position, frameUrl]);
  return wanted !== null && focused !== null && identity(wanted) === identity(focused) ? focused : null;
}

function bytesOf(text: string): number {
  return Buffer.byteLength(JSON.stringify(text));
}

/** What was read, cut where a file could not hold it all. A text that was cut says so. */
function capped(reads: ReadonlyMap<string, string>): Record<string, string> {
  // The names are all kept, each with room for its line and for the mark.
  let left = MAX_READS_BYTES;
  for (const name of reads.keys()) {
    left -= bytesOf(name) + bytesOf(CUT) + 10;
  }
  return Object.fromEntries(
    Array.from(reads, ([name, text]) => {
      const kept = cut(text, Math.max(left, 0));
      left -= bytesOf(kept);
      return [name, kept === text ? text : kept + CUT];
    }),
  );
}

/** The start of `text` that takes at most `max` bytes as JSON. */
function cut(text: string, max: number): string {
  if (bytesOf(text) <= max) {
    return text;
  }
  let [fits, over] = [0, text.length];
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if (bytesOf(text.slice(0, middle)) <= max) {
      fits = middle;
    } else {
      over = middle;
    }
  }
  // Never half a surrogate pair.
  return text.slice(0, fits).replace(/[\ud800-\udbff]$/u, "");
}
