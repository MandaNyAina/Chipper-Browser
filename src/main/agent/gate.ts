/**
 * What stands between a task and the user's accounts. The Ask agent (`tool-runner`) and the replay of
 * a library entry (`replay`) act through this same code: every action is decided on by the policy
 * right before it is done, on facts read from the page at that moment, and every read marks the
 * accounts it came from.
 */

import { isAccountHost } from "../../shared/agent-config";
import { decide, destinationOf, reachedBy } from "../../shared/agent-policy";
import type { ActionFacts, ActionKind, AskReason, Conversation, Reach } from "../../shared/agent-types";
import { readTotal } from "../../shared/amount";
import { coversRequest, ruleAllows } from "../../shared/approval-rule";
import type { StoppedNavigation } from "../../shared/navigation-fence";
import { clipText } from "../../shared/text";
import { AgentFilesError } from "../stores/agent-files";
import type { AgentSettingsStore } from "../stores/agent-settings-store";
import type { ApprovalStore } from "../stores/approval-store";
import { type BrowserDriver, type Inspected, mayHaveHappened, Refusal, UncertainError } from "./driver";
import { type Action, isStillApproved, type Look, originOf } from "./look";
import type { Prepared } from "./page-network";

/** A tab made for the agent. When a popup it opened comes to the front of it, both change. */
export interface AgentTab {
  readonly webContentsId: number;
  readonly driver: BrowserDriver;
  /** Whether this is one of its tabs, the ones behind a popup included. */
  owns(webContentsId: number): boolean;
  closed(): boolean;
  /**
   * From now on, once one of `tainted` was read, the tabs only load pages of these and of `allowed`
   * (`shared/navigation-fence`). `approved`: those of `allowed` the user has just said yes to.
   */
  arm(tainted: readonly string[], allowed: readonly string[], approved?: readonly string[]): void;
  /** The agent goes on in its tabs: the fence stands again, if the user's input had lifted it. */
  raise(): void;
  /** Where the fence last kept a tab from going, once. */
  takeStopped(): StoppedNavigation | null;
  /** Whether a page is on its way in the tab in front. Absent: it cannot be told. */
  isLoading?(): boolean;
  /**
   * Whether a request that one of its tabs started from `from` to `to` has not ended; `lastFrom` is
   * the start of the latest action. Absent: it cannot be told.
   */
  pendingBetween?(from: number, lastFrom: number, to: number, forText?: boolean): boolean;
  /** While the user has them, nothing that its tabs send or get is recorded. */
  hold(on: boolean): void;
  /**
   * The agent is done with its tabs. They close, unless the user used or is looking at one: then
   * they stay, as ordinary tabs. Nothing may be done with them after.
   */
  release(): void;
}

/** The run was stopped while a tool waited. Nothing is sent or recorded. */
export class StoppedError extends Error {}

/** The user closed the agent's tab. The run ends. */
export class TabClosedError extends Error {}

type DenyReason = keyof typeof REFUSALS;

/** The policy or the user said no. `message` is for the model. */
export class RefusedError extends Error {
  constructor(
    message: string,
    /** Why the policy refused; `null` when the user did. */
    readonly denied: DenyReason | null,
  ) {
    super(message);
  }
}

export interface Takeover {
  /** What the tab showed; `null` when it is not known. */
  readonly url: string | null;
  /** In ms since the epoch. */
  readonly at: number;
}

/** The run, as its tools see it. Every wait throws {@link StoppedError} once the run is over. */
export interface RunControl {
  /** Each account read, every time, when what is read goes to someone who must be asked about it. */
  readonly readAccounts?: Set<string>;
  readonly conversation: Conversation;
  /** Whoever asked for this stopped waiting: what was asked of the user was then refused for them. */
  readonly cancelled?: boolean;
  /** Aborted once the run is over. */
  readonly signal: AbortSignal;
  /** Each time the user was seen using the tab. */
  readonly takeovers: readonly Takeover[];
  /** What was done in this run, by the task or an entry it ran, with an unknown result or a refusal of the site. */
  readonly doubted: ActionFacts[];
  isPaused(): boolean;
  /** Settles once the user is not using the tab. */
  resumed(): Promise<void>;
  throwIfOver(): void;
  sleep(ms: number): Promise<void>;
  approve(call: Action, look: Look, reason: AskReason, mayBeDone: boolean): Promise<boolean>;
  question(text: string): Promise<string>;
}

/** Times one action is asked about again because its page changed while it was approved. */
const MAX_ASKS = 5;

export interface GateDeps {
  readonly approvals: Pick<ApprovalStore, "list">;
  readonly allowLoopback: Reach;
  /** The user's listed accounts. Throws when they cannot be read. */
  accounts(): readonly string[];
  /** The tab of the run, or `null` before its first page. */
  tab(): AgentTab | null;
}

export const NO_PAGE = "there is no web page the agent may read here: use open_url";
const MAX_ERROR_CHARS = 500;
/** A site that sends the tab away again each time it is let through is given up on. */
const MAX_FOLLOWED = 5;

const REFUSALS = {
  "forbidden-target": "this address is not allowed: only public http and https sites are",
  "secret-field": "this field is secret: use ask_user so that the user fills it in the tab",
} as const;

/** Why an address is refused. Where only one origin is allowed, public sites are not. */
export function forbiddenText(reach: Reach): string {
  return typeof reach === "object" ? `this address is not allowed: only ${reach.only} is` : REFUSALS["forbidden-target"];
}

export class Gate {
  constructor(
    private readonly deps: GateDeps,
    private readonly run: RunControl,
    /** Actions with an unknown result, of earlier runs too: the user is told when asked again. */
    private readonly uncertain = new Set<string>(),
  ) {}

  /**
   * Lets an action through, or throws. Gives back the look it was allowed on: its token is the one
   * to act with, so that what is done is what was decided on, or what the user approved.
   */
  async pass(call: Action, saw: (look: Look) => void, lookAtPage: () => Promise<Look>): Promise<Look> {
    // Put here, so that no caller can leave out what a rule must know.
    const look = async (): Promise<Look> => {
      const from = this.shownUrl();
      let seen: Look;
      try {
        seen = await lookAtPage();
      } catch (error) {
        if (call.name === "request") {
          this.mark([from, this.shownUrl(), call.request.url]); // What the page lacks, such as a token, tells something of the account.
        }
        throw error;
      }
      return { ...seen, facts: { ...seen.facts, input: inputOf(call) } };
    };
    let now = await this.undisturbed(look);
    for (let asked = 0; ; asked++) {
      saw(now);
      const decision = decide(now.facts);
      if (decision.verdict === "deny") {
        const { reason } = decision;
        throw new RefusedError(reason === "forbidden-target" ? forbiddenText(this.deps.allowLoopback) : REFUSALS[reason], reason);
      }
      if (decision.verdict === "allow" || this.isRemembered(now, decision.reason)) {
        return now;
      }
      // An answer given at once, by Bypass, would otherwise spin on a page that never stays the same.
      if (asked === MAX_ASKS) {
        throw new Refusal("the page keeps changing: nothing was done");
      }
      if (!(await this.run.approve(call, now, decision.reason, this.uncertain.has(identityOf(now))))) {
        throw new RefusedError("the user refused this action: do not try to reach the same effect another way", null);
      }
      const approved = now;
      // The page had all the time of the answer to change.
      now = await this.undisturbed(look);
      if (call.name === "request" && (now.driver !== approved.driver || now.facts.pageUrl !== approved.facts.pageUrl)) {
        // The same one from another page is not what was approved. A page that came at the same address fails when it is sent.
        throw new Refusal("the page changed: nothing was sent");
      }
      if (isStillApproved(approved, now, decision.reason)) {
        return { ...approved, wasApproved: true };
      }
    }
  }

  /** Does what was let through. An {@link UncertainError} says that it may have been done all the same. */
  async send({ driver, ...look }: Look, action: (driver: BrowserDriver) => Promise<void>): Promise<void> {
    if (driver === null) {
      throw new Error(NO_PAGE);
    }
    const { request, pageUrl, targetUrl } = look.facts;
    this.arm(look);
    try {
      await action(driver);
    } catch (error) {
      if (request !== null) {
        // However it failed: a status, a sign-in page or a value that changed tells something of the account.
        this.mark([pageUrl, targetUrl]);
      }
      if (!mayHaveHappened(error)) {
        throw error;
      }
      this.doubt(look);
      throw error instanceof UncertainError ? error : new UncertainError(`${messageOf(error)}: the result is unknown, do not repeat the action`);
    }
  }

  /**
   * Opens an address that was let through. One the user was asked about, now or by an "Always", may have reached the
   * site even though no page came: only a {@link Refusal} says that it did not.
   */
  async opening(look: Look, open: () => Promise<void>): Promise<void> {
    this.arm(look);
    try {
      await open();
    } catch (error) {
      if (!(error instanceof Refusal) && decide(look.facts).verdict === "ask") {
        this.doubt(look);
      }
      throw error;
    }
  }

  /**
   * An action may lead elsewhere than it says, by a redirect or by the page it opens: the fence holds
   * that back before anything leaves, and here the user is asked as for any address. Only an address
   * can be opened after the fact, never what a form would have sent. Gives what to tell, or `null`
   * when nothing was held back; throws when the tab does not go there.
   */
  async followStopped(): Promise<string | null> {
    let told: string | null = null;
    let failure: unknown = null;
    for (let followed = 0; ; followed++) {
      const tab = this.deps.tab();
      if (tab === null || tab.closed()) {
        return told;
      }
      if (!this.run.isPaused()) {
        tab.raise();
      }
      const stopped = tab.takeStopped();
      if (stopped === null) {
        if (failure !== null) {
          throw loadFailure(failure);
        }
        return told;
      }
      const { url, method } = stopped;
      const away = `the page tried to send the tab to ${originOf(url) ?? "another site"}, another site than the account that was read, and was stopped`;
      if (followed === MAX_FOLLOWED) {
        throw new Refusal(`${away}: it does so again and again`);
      }
      if (method !== "GET") {
        throw new Refusal(`${away}: what a form was to send there is not sent`);
      }
      let look: Look;
      try {
        look = await this.pass({ name: "open_url", url }, () => undefined, () => Promise.resolve(this.lookAtAddress(url)));
      } catch (error) {
        throw error instanceof RefusedError ? new RefusedError(`${away}. ${error.message}`, error.denied) : error;
      }
      failure = null;
      try {
        await this.opening(look, () => tab.driver.open(url));
      } catch (error) {
        failure = error; // It may have been sent on again.
      }
      told = `Note: ${away}; the user agreed, and it was opened.`;
    }
  }

  private arm({ facts, wasApproved }: Pick<Look, "facts" | "wasApproved">): void {
    // Neither loads a page.
    if (facts.kind === "request" || facts.kind === "remember") {
      return;
    }
    const destination = destinationOf(facts);
    const allowed = destination === null ? [] : reachedBy(destination).map(({ origin }) => origin);
    this.deps.tab()?.arm(this.run.conversation.taintedOrigins, allowed, wasApproved === true ? allowed : []);
  }

  /** What was done may not have ended: in this run, the user is asked before it is done again. */
  doubt(look: Pick<Look, "facts">): void {
    this.run.doubted.push(look.facts);
    this.uncertain.add(identityOf(look));
  }

  /** Does `work` while the user leaves the tab alone, again if they did not. It must not act. */
  async undisturbed<T>(work: () => Promise<T>): Promise<T> {
    for (;;) {
      await this.run.resumed();
      const result = await work();
      this.run.throwIfOver();
      if (!this.run.isPaused()) {
        return result;
      }
    }
  }

  /**
   * Marks the accounts the content comes from. The caller saves that before it sends anything.
   * `sourcesOf` tells the documents it came from, besides the page itself.
   */
  async checkedRead<T>(
    take: (driver: BrowserDriver) => Promise<T>,
    sourcesOf: (driver: BrowserDriver) => readonly string[] = (driver) => driver.sources(),
  ): Promise<T> {
    const driver = this.driver();
    if (this.isForbidden(driver.currentUrl())) {
      throw new Error(NO_PAGE);
    }
    const content = await take(driver);
    const url = driver.currentUrl();
    const sources = [url, ...sourcesOf(driver)];
    // A page may lead or embed what is on this computer or its network.
    if (this.isForbidden(url) || sources.some((source) => /^https?:/iu.test(source) && this.isForbidden(source))) {
      throw new Error(NO_PAGE);
    }
    this.mark(sources);
    return content;
  }

  /** From now on, what leaves to a site other than these accounts is asked about. */
  private mark(sources: readonly (string | null)[]): void {
    const { taintedOrigins } = this.run.conversation;
    const accounts = this.deps.accounts();
    for (const source of sources) {
      const origin = originOf(source);
      if (origin !== null && isAccountHost(new URL(origin).hostname, accounts)) {
        this.run.readAccounts?.add(origin);
        if (!taintedOrigins.includes(origin)) {
          taintedOrigins.push(origin);
        }
      }
    }
  }

  lookAtAddress(url: string, more: Partial<ActionFacts> = {}): Look {
    const tab = this.deps.tab();
    if (tab?.closed() === true) {
      throw new TabClosedError();
    }
    const facts = this.facts("open_url", { ...more, pageUrl: tab?.driver.currentUrl() ?? null, targetUrl: url });
    return { facts, inspected: null, driver: tab?.driver ?? null };
  }

  lookAt(kind: ActionKind, driver: BrowserDriver, inspected: Inspected | null, more: Partial<ActionFacts>): Look {
    const facts = this.facts(kind, {
      ...more,
      // The element's own document: in a frame, that is where the action goes.
      pageUrl: inspected?.frameUrl ?? driver.currentUrl(),
      targetUrl: inspected?.element.href ?? null,
      element: inspected?.element ?? null,
      place: inspected?.place ?? "unknown",
      ...readTotal(inspected?.pageText ?? null),
    });
    return { facts, inspected, driver };
  }

  /** `driver`: the tab whose page the request was prepared in. */
  lookAtRequest(driver: BrowserDriver, prepared: Prepared): Look {
    const { facts: request, documentUrl, pageText } = prepared;
    const facts = this.facts("request", { pageUrl: documentUrl, targetUrl: request.spec.url, request, ...readTotal(pageText) });
    return { facts, inspected: null, driver, token: prepared.token };
  }

  facts(kind: ActionKind, more: Partial<ActionFacts>): ActionFacts {
    const { visitedOrigins, taintedOrigins } = this.run.conversation;
    return {
      kind,
      pageUrl: null,
      targetUrl: null,
      element: null,
      key: null,
      input: null,
      place: "unknown",
      visitedOrigins,
      taintedOrigins,
      accounts: this.deps.accounts(),
      modelFlaggedSensitive: false,
      // Nothing was read: not the same as a page that shows no total.
      ...readTotal(null),
      request: null,
      allowLoopback: this.deps.allowLoopback,
      ...more,
    };
  }

  /** The tab in front. Throws when there is none, or when the user closed it. */
  driver(): BrowserDriver {
    const tab = this.deps.tab();
    if (tab === null) {
      throw new Error(NO_PAGE);
    }
    if (tab.closed()) {
      throw new TabClosedError();
    }
    return tab.driver;
  }

  site(): string | null {
    return originOf(this.shownUrl());
  }

  /** `null`: there is no tab, or not any more. */
  private shownUrl(): string | null {
    const tab = this.deps.tab();
    return tab === null || tab.closed() ? null : tab.driver.currentUrl();
  }

  noteVisit(): void {
    const origin = this.site();
    const { visitedOrigins } = this.run.conversation;
    if (origin?.startsWith("http") === true && !visitedOrigins.includes(origin)) {
      visitedOrigins.push(origin);
    }
  }

  private isRemembered(look: Look, reason: AskReason): boolean {
    const { doubted } = this.run;
    // Never sent again by itself in one run, whatever was granted. Another value of a field that may change is the same request.
    return (
      !doubted.some((facts) => identityOf({ facts }) === identityOf(look)) &&
      this.deps.approvals.list().some((rule) => ruleAllows(rule, look.facts, reason) && !doubted.some((facts) => coversRequest(rule, facts)))
    );
  }

  private isForbidden(url: string): boolean {
    return decide(this.facts("open_url", { targetUrl: url })).verdict === "deny";
  }
}

/** The user's listed accounts. Throws when they cannot be read: none would be protected. */
export function accountsOf(settings: Pick<AgentSettingsStore, "view">): readonly string[] {
  const { accounts, lockedReason } = settings.view();
  if (lockedReason !== null) {
    throw new Error("the list of the user's accounts cannot be read");
  }
  return accounts;
}

/** What to tell of an address that did not open. The browser's own message quotes it, and a redirect may have changed it. */
export function loadFailure(error: unknown): unknown {
  const code = /\bERR_[A-Z_]+\b/u.exec(error instanceof Error ? error.message : "")?.[0];
  return code === undefined ? error : new Error(`the page could not be opened (${code})`);
}

/** For the model and the steps. A system error may quote a path, and with it the user's name. */
export function messageOf(error: unknown): string {
  if (!(error instanceof Error) || (!(error instanceof AgentFilesError) && "code" in error)) {
    return "the action failed";
  }
  return clipText(error.message, MAX_ERROR_CHARS);
}

/** What the call puts in the page or in the notes. */
function inputOf(call: Action): string | null {
  switch (call.name) {
    case "type":
      return call.text;
    case "select":
      return call.value;
    case "remember":
      return call.note;
    default:
      return null;
  }
}

/** What makes two actions the same one to the user. */
function identityOf({ facts }: Pick<Look, "facts">): string {
  if (facts.request !== null) {
    return JSON.stringify([facts.kind, facts.request.fingerprint]); // From whatever page it is sent.
  }
  if (facts.kind === "open_url") {
    // Wherever the tab is. The part after `#` is not sent to the site.
    return JSON.stringify([facts.kind, facts.targetUrl?.replace(/#.*$/su, "") ?? null]);
  }
  return JSON.stringify([facts.kind, facts.key, originOf(facts.pageUrl), facts.element?.role, facts.element?.name]);
}
