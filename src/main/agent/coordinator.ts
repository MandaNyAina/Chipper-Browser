/**
 * The Ask agent in the main process: starts a task, passes the tool calls of the agent process to
 * {@link ToolRunner}, and holds what waits for the user. Library entries are replayed from here too,
 * as only one of the two may run at a time, and both ask the user in the same way.
 *
 * Fail closed: without an answer nothing is done; a task that stops, for any reason, throws away
 * what it was asking; and nothing read from a page is sent before the conversation is saved with
 * the accounts it came from.
 */

import { isAccountHost } from "../../shared/agent-config";
import { ruleFor } from "../../shared/agent-policy";
import type { AgentToMain, MainToAgent } from "../../shared/agent-protocol";
import type { Amount, Conversation } from "../../shared/agent-types";
import { parseCleanup, type SaveChoices } from "../../shared/cleanup";
import { LibraryError, type RunResult } from "../../shared/library";
import { clipText } from "../../shared/text";
import { newTabMemory, type Trace, TraceRecorder } from "../../shared/trace";
import { type AgentFiles, AgentFilesError } from "../stores/agent-files";
import type { AgentSettingsStore } from "../stores/agent-settings-store";
import type { ApprovalStore } from "../stores/approval-store";
import type { LibraryStore } from "../stores/library-store";
import { Asides, type Usage } from "./asides";
import { accountsOf, type AgentTab, StoppedError, TabClosedError } from "./gate";
import { type ApprovalRequest, visible } from "./look";
import { replay } from "./replay";
import { Run } from "./run";
import { type Draft, draftOf, type EntryLabels, entryOf, mergeCleanup, stepsForModel } from "./saving";
import { ToolRunner } from "./tool-runner";

export type { ApprovalRequest } from "./look";
export type { AgentTab } from "./gate";

/** The channel to one agent process. */
export interface AgentLink {
  send(message: MainToAgent): void;
  onMessage(listener: (message: AgentToMain) => void): void;
  /** The process ended, or can no longer be trusted. */
  onExit(listener: () => void): void;
}

export interface AgentState {
  /** The object being filled: read it, never keep or change it. */
  readonly conversation: Conversation | null;
  readonly running: boolean;
  /** The user acted in the agent's tab: it waits for `resume`. */
  readonly paused: boolean;
  readonly approval: ApprovalRequest | null;
  readonly question: { readonly id: string; readonly text: string } | null;
  readonly error: string | null;
  /** The latest task of the conversation, once it ran to its end: it can be saved unless `blocked`. */
  readonly ended: { readonly id: string; readonly title: string; readonly blocked: string | null } | null;
}

export interface CoordinatorDeps {
  /** The agent process in use, or a new one. */
  readonly link: () => AgentLink;
  readonly openTab: () => AgentTab;
  readonly settings: AgentSettingsStore;
  readonly approvals: ApprovalStore;
  readonly files: AgentFiles;
  /** Without it, nothing can be saved or replayed. */
  readonly library?: Pick<LibraryStore, "add" | "get" | "setLastRun">;
  readonly skillsDir: string;
  /** Tests only: lets the agent reach pages served on this computer. */
  readonly allowLoopback: boolean;
  readonly changed: (state: AgentState) => void;
}

/** Most tool calls of one task. */
export const MAX_CALLS = 50;
/** Longer than the limit the agent process sets itself. */
const TEST_TIMEOUT_MS = 45_000;
const CLEANUP_TIMEOUT_MS = 105_000;
const MAX_TITLE_CHARS = 80;

const NOT_READY = "no provider configured";
const DIED = "The agent stopped unexpectedly.";
const FAILED = "The task failed.";
const STOPPED = "The task was stopped. An action already under way may still have gone through: check the site.";
const BUSY = "a task is already running";
const NO_ENTRY = "This entry no longer exists.";
const NOT_ENDED = "Only the latest task can be saved, once it ran to its end.";
const BAD_CLEANUP = "What the AI proposed cannot be used. The steps are as they were recorded.";
const NOT_SAVED = "The conversation could not be saved, so the task was stopped.";

export class AgentCoordinator {
  /** What runs: a task or a replay. */
  private current: Run | null = null;
  private conversation: Conversation | null = null;
  private error: string | null = null;
  /** The tab of the shown conversation, until the user takes it over. */
  private tab: AgentTab | null = null;
  /** What the latest task of the shown conversation did. */
  private recorder = new TraceRecorder();
  /** That task, once it ran to its end. Stopped or failed, it would be replayed half way. */
  private ended: { readonly id: string; readonly title: string } | null = null;
  /** Of `tab`, for the next task of the conversation. */
  private memory = newTabMemory();
  /** The last action and the last save of the runs before. Never rejects. */
  private previous: Promise<void> = Promise.resolve();
  /** Actions of any run with an unknown result. For as long as the browser runs: an entry is easily run again. */
  private readonly uncertain = new Set<string>();
  private readonly known = new WeakSet<AgentLink>();
  private readonly asides = new Asides(() => this.connect());

  constructor(private readonly deps: CoordinatorDeps) {}

  /** Whether a task can start. With settings that cannot be read, no account would be protected. */
  ready(): boolean {
    return this.deps.settings.view().lockedReason === null && this.deps.settings.credentials() !== null;
  }

  state(): AgentState {
    const { current: run } = this;
    return {
      conversation: this.conversation,
      running: run !== null,
      paused: run?.isPaused() ?? false,
      approval: run?.approval?.request ?? null,
      question: run?.asked ? { id: run.asked.id, text: visible(run.asked.text) } : null,
      error: this.error,
      ended: this.endedState(),
    };
  }

  private endedState(): AgentState["ended"] {
    if (this.ended === null || this.isRunning()) {
      return null;
    }
    const { steps, blocked } = this.recorder.trace();
    return steps.length === 0 && blocked === null ? null : { ...this.ended, blocked };
  }

  /** The steps of the latest task of the shown conversation, so far when it still runs. */
  trace(): Trace {
    return this.recorder.trace();
  }

  /**
   * The trace of the task the page shows. Another one may have taken its place since: what the user
   * chose would then be about other steps.
   */
  private endedTrace(id: string): Trace {
    if (this.endedState()?.id !== id) {
      throw new CoordinatorError(this.isRunning() ? BUSY : NOT_ENDED);
    }
    const trace = this.recorder.trace();
    if (trace.blocked !== null) {
      throw new LibraryError(trace.blocked);
    }
    return trace;
  }

  /** What would be saved. Throws when the choices cannot be applied. */
  draft(id: string, choices: SaveChoices): Draft {
    return draftOf(this.endedTrace(id), choices, accountsOf(this.deps.settings));
  }

  /** Saves the latest task in the library. */
  async save(id: string, choices: SaveChoices, labels: EntryLabels): Promise<void> {
    const entry = entryOf(this.endedTrace(id), choices, labels);
    if (this.deps.library === undefined) {
      throw new CoordinatorError("There is no library.");
    }
    await this.deps.library.add(entry);
  }

  /**
   * Asks the model which steps to leave out and which values to name. It is given the steps left,
   * without the text of their rows. Gives the user's choices with the model's added.
   */
  async cleanUp(id: string, choices: SaveChoices): Promise<{ choices: SaveChoices; name: string; description: string }> {
    const steps = stepsForModel(this.endedTrace(id), choices);
    if (this.deps.settings.keyPending) {
      await this.deps.settings.unlock();
    }
    this.throwIfNotReady();
    const config = this.deps.settings.credentials();
    if (config === null) {
      throw new CoordinatorError(NOT_READY);
    }
    const { conversation } = this;
    const answer = await this.asides.ask(
      (runId) => ({ type: "cleanup", runId, config, steps }),
      CLEANUP_TIMEOUT_MS,
      (usage) => {
        this.countAside(conversation, usage);
      },
    );
    if (answer.type === "error") {
      throw new CoordinatorError(answer.message);
    }
    const trace = this.endedTrace(id);
    try {
      const cleanup = parseCleanup(answer.type === "cleaned" ? answer.proposal : null);
      return { choices: mergeCleanup(trace, choices, cleanup), name: cleanup.name, description: cleanup.description };
    } catch (cause) {
      throw new CoordinatorError(BAD_CLEANUP, { cause });
    }
  }

  /** Starts a task, in a new conversation or in a saved one. Settles once it runs. */
  async ask(prompt: string, conversationId: string | null): Promise<void> {
    if (this.current !== null) {
      throw new CoordinatorError(BUSY);
    }
    // With a saved key still to be decrypted, `start` tells.
    if (!this.deps.settings.keyPending) {
      this.throwIfNotReady();
    }
    if (prompt.trim() === "") {
      throw new CoordinatorError("the request is empty");
    }
    const run = new Run(
      conversationId,
      () => this.deps.approvals.lockedReason === null,
      () => {
        this.notify();
      },
    );
    this.current = run;
    this.error = null;
    this.record();
    this.notify();
    try {
      await this.start(run, prompt);
    } catch (error) {
      if (run.over) {
        return; // Stopped meanwhile: the state says so.
      }
      const message = error instanceof AgentFilesError || error instanceof CoordinatorError ? error.message : "The agent could not be started.";
      this.finish(run, message, true);
      throw new CoordinatorError(message, { cause: error });
    }
  }

  /**
   * Replays a library entry in a tab of its own, and keeps its result. Needs no provider. Settles
   * once it ended; `stop` ends it as a failed one. When only the result could not be kept, `state`
   * tells why: what was done is done.
   */
  run(id: string, values: Readonly<Record<string, string>>): Promise<RunResult> {
    const { approvals, files, library, settings } = this.deps;
    const refusal = this.current !== null ? BUSY : library === undefined ? NO_ENTRY : settings.view().lockedReason;
    if (refusal !== null || library === undefined) {
      return Promise.reject(new CoordinatorError(refusal ?? NO_ENTRY));
    }
    const run = new Run(
      null,
      () => approvals.lockedReason === null,
      () => {
        this.notify();
      },
      true,
    );
    run.conversation = files.create("");
    this.current = run;
    this.error = null;
    // The run before may still be ending an action.
    const result = this.previous.then(() => this.replay(run, library, id, values));
    run.work = result.then(
      () => undefined,
      () => undefined,
    );
    this.notify();
    return result;
  }

  /**
   * The user's answer. An unknown id, such as that of a request thrown away, does nothing. Throws
   * when an "Always" cannot be granted: the request then still waits.
   */
  async answer(requestId: string, choice: "once" | "always" | "no", maxAmount: Amount | null): Promise<void> {
    const { current: run } = this;
    const pending = run?.approval ?? null;
    if (run === null || pending?.request.id !== requestId) {
      return;
    }
    if (choice !== "always") {
      pending.settle(choice === "once");
      return;
    }
    if (pending.saving) {
      return;
    }
    const { facts, reason, request } = pending;
    const rule = request.canRemember ? ruleFor(facts, reason, maxAmount) : null;
    if (rule === null) {
      throw new CoordinatorError(request.canRemember ? "Enter a maximum amount and its currency." : "This action must be approved each time.");
    }
    const { total } = request;
    if (total !== null && rule.maxAmount !== null && (total.currency !== rule.maxAmount.currency || total.value > rule.maxAmount.value)) {
      throw new CoordinatorError("The total shown on the page is over this maximum.");
    }
    pending.saving = true;
    try {
      await this.deps.approvals.add(rule);
    } finally {
      pending.saving = false;
    }
    if (run.approval !== pending) {
      // Refused or stopped while it was being saved: that came last.
      await this.deps.approvals.remove(rule.id);
      return;
    }
    pending.settle(true);
  }

  /** The user's answer to the agent's question. */
  reply(questionId: string, text: string): void {
    const asked = this.current?.asked ?? null;
    if (asked?.id === questionId) {
      asked.settle(text);
    }
  }

  stop(): void {
    if (this.current !== null) {
      this.finish(this.current, STOPPED, true);
    }
  }

  resume(): void {
    this.current?.resume();
    this.notify();
  }

  /** The user clicked or typed in this tab, or sent it somewhere. */
  userActed(webContentsId: number): void {
    const { current, tab } = this;
    if (current?.tab?.owns(webContentsId) === true) {
      // Each time: the replay looks at where each was.
      current.pause(current.tab.closed() ? null : current.tab.driver.currentUrl());
      this.notify();
      return;
    }
    // While an entry is replayed, the conversation shown is between two tasks.
    const run = this.task;
    if (tab?.owns(webContentsId) !== true) {
      return;
    }
    const url = tab.webContentsId === webContentsId && !tab.closed() ? tab.driver.currentUrl() : null;
    if (run?.started !== true) {
      if (this.recorder.isActing) {
        this.recorder.userActed(url, false); // Stopped, but its last action has not ended.
      }
      this.dropTab(); // Between two tasks it becomes the user's: the next one opens its own.
      return;
    }
    // During a question the agent does nothing, and the user may be signing in as it asked.
    const wasAsked = run.asked !== null;
    this.recorder.userActed(url, wasAsked);
    if (!wasAsked && !run.isPaused()) {
      run.pause(url);
      this.notify();
    }
  }

  /** Checks the provider: `null` when it works, else what to tell the user. */
  async test(): Promise<string | null> {
    if (this.deps.settings.keyPending) {
      await this.deps.settings.unlock();
    }
    const config = this.deps.settings.credentials();
    if (config === null || !this.ready()) {
      return this.deps.settings.view().lockedReason ?? NOT_READY;
    }
    const { skillsDir } = this.deps;
    const answer = await this.asides.ask((runId) => ({ type: "test", runId, config, skillsDir }), TEST_TIMEOUT_MS);
    return answer.type === "error" ? answer.message : null;
  }

  /** Shows a saved conversation. Not while a task runs: the panel shows that one. */
  async open(id: string): Promise<void> {
    if (this.isRunning()) {
      throw new CoordinatorError(BUSY);
    }
    const conversation = await this.deps.files.get(id);
    if (conversation === null) {
      throw new CoordinatorError("This conversation cannot be read.");
    }
    if (this.isRunning()) {
      return; // A task started while it was read.
    }
    if (conversation.id !== this.conversation?.id) {
      this.dropTab(); // The tab belongs to the conversation left.
      this.record();
    }
    this.conversation = conversation;
    this.error = null;
    this.notify();
  }

  /** Tokens spent on a conversation between two tasks. */
  private countAside(conversation: Conversation | null, usage: Usage): void {
    if (conversation === null || conversation !== this.conversation || this.isRunning()) {
      return;
    }
    countTokens(conversation, usage);
    // In line with the other saves: the next task waits for it before it reads the file.
    this.previous = this.previous.then(() => this.keep(conversation)).catch(() => undefined);
    this.notify();
  }

  /** Starts a new trace. The task before can no longer be saved. */
  private record(memory = newTabMemory()): void {
    this.recorder = new TraceRecorder(memory);
    this.ended = null;
  }

  private throwIfNotReady(): void {
    if (!this.ready()) {
      throw new CoordinatorError(this.deps.settings.view().lockedReason ?? NOT_READY);
    }
  }

  /**
   * Lets go of the tab: it is the user's from now on, or it closes. Once the action under way, if
   * any, has ended: letting go in the middle would hide what it did.
   */
  private dropTab(): void {
    const { tab } = this;
    this.tab = null;
    this.memory = newTabMemory();
    if (tab !== null) {
      void this.previous.then(() => {
        tab.release();
      });
    }
  }

  /** The task of the agent that runs, not a replay. */
  private get task(): Run | null {
    return this.current?.isReplay === true ? null : this.current;
  }

  private isRunning(): boolean {
    return this.current !== null;
  }

  /** Settles once what the ended runs did is saved: awaited before the browser quits. */
  flush(): Promise<void> {
    return this.previous;
  }

  /** Deletes a conversation, once the task that fills it has stopped and can no longer save it. */
  async deleteConversation(id: string): Promise<void> {
    if (this.task !== null && (this.task.conversationId === id || this.conversation?.id === id)) {
      this.stop();
    }
    await this.previous;
    await this.deps.files.delete(id);
    if (this.task === null && this.conversation?.id === id) {
      this.dropTab();
      this.record();
      this.conversation = null;
      this.error = null;
      this.notify();
    }
  }

  private async start(run: Run, prompt: string): Promise<void> {
    // The run before may still be ending an action, and saving it.
    await this.previous;
    run.throwIfOver();
    const { files, settings, skillsDir } = this.deps;
    await settings.unlock();
    run.throwIfOver();
    this.throwIfNotReady();
    const { conversationId } = run;
    const conversation = conversationId === null ? files.create(prompt) : await files.get(conversationId);
    if (conversation === null) {
      throw new CoordinatorError("This conversation cannot be read.");
    }
    const memory = await files.memory();
    run.throwIfOver();
    if (conversation.id !== this.conversation?.id || this.tab?.closed() === true) {
      this.dropTab();
    }
    // A site listed as an account since it was visited: what was read there is in the history.
    const { accounts } = settings.view();
    for (const origin of conversation.visitedOrigins) {
      if (URL.canParse(origin) && isAccountHost(new URL(origin).hostname, accounts) && !conversation.taintedOrigins.includes(origin)) {
        conversation.taintedOrigins.push(origin);
      }
    }
    const history = conversation.messages.filter(({ text }) => text.trim() !== "");
    conversation.messages.push({ role: "user", text: prompt });
    run.conversation = conversation;
    this.conversation = conversation;
    this.notify();
    await this.keep(conversation);
    run.throwIfOver();
    const config = settings.credentials();
    if (config === null || !this.ready()) {
      throw new CoordinatorError(NOT_READY);
    }
    this.record(this.memory);
    run.tools = new ToolRunner(
      {
        ...this.deps,
        trace: this.recorder,
        uncertain: this.uncertain,
        tab: () => this.tab,
        openTab: () => (this.tab = this.deps.openTab()),
      },
      run,
    );
    run.link = this.connect();
    run.link.send({ type: "start", runId: run.id, config, skillsDir, memory, history, prompt });
  }

  private async replay(run: Run, library: Pick<LibraryStore, "get" | "setLastRun">, id: string, values: Readonly<Record<string, string>>): Promise<RunResult> {
    const { allowLoopback, approvals, openTab, settings } = this.deps;
    let failure: string | null = null;
    try {
      const entry = await library.get(id);
      if (entry === null) {
        throw new LibraryError(NO_ENTRY);
      }
      const result = await replay(entry, values, {
        run,
        approvals,
        allowLoopback,
        uncertain: this.uncertain,
        accounts: () => accountsOf(settings),
        tab: () => run.tab,
        openTab: () => (run.tab = openTab()),
      });
      run.tab?.release();
      await library.setLastRun(id, result).catch((error: unknown) => {
        failure = `The result could not be saved. ${error instanceof LibraryError ? error.message : ""}`.trim();
      });
      return result;
    } catch (cause) {
      failure = cause instanceof LibraryError ? cause.message : FAILED;
      throw new CoordinatorError(failure, { cause });
    } finally {
      if (!run.over) {
        this.finish(run, failure, false);
      } else if (failure !== null && this.current === null) {
        this.error = failure; // Stopped meanwhile.
        this.notify();
      }
    }
  }

  private connect(): AgentLink {
    const link = this.deps.link();
    if (!this.known.has(link)) {
      this.known.add(link);
      link.onMessage((message) => {
        this.receive(link, message);
      });
      link.onExit(() => {
        this.lost(link);
      });
    }
    return link;
  }

  private lost(link: AgentLink): void {
    this.asides.lost(link, DIED);
    if (this.current?.link === link) {
      this.finish(this.current, DIED, false);
    }
  }

  private receive(link: AgentLink, message: AgentToMain): void {
    if (this.asides.receive(link, message)) {
      return;
    }
    const { current: run } = this;
    // A message of a run that is over, or of another process, has no effect.
    if (run?.link !== link || run.id !== message.runId) {
      return;
    }
    switch (message.type) {
      case "usage":
        countTokens(run.conversation, message);
        this.notify();
        break;
      case "cleaned":
        break; // Nothing asked for it.
      case "done":
        if (message.text.trim() !== "") {
          run.conversation.messages.push({ role: "assistant", text: message.text });
        }
        this.ended = { id: globalThis.crypto.randomUUID(), title: titleOf(run.conversation) };
        this.finish(run, null, false);
        break;
      case "error":
        this.finish(run, message.message, false);
        break;
      case "tool-call":
        this.receiveCall(run, message);
        break;
    }
  }

  private receiveCall(run: Run, call: Extract<AgentToMain, { type: "tool-call" }>): void {
    run.calls += 1;
    if (run.calls > MAX_CALLS) {
      const content = "the task reached its limit of tool calls";
      this.send(run, { type: "tool-result", callId: call.callId, ok: false, content, image: null });
      this.finish(run, `The task was stopped at its limit of ${String(MAX_CALLS)} actions.`, true);
      return;
    }
    // One at a time, whatever the agent process sends: each is decided on what the last one left.
    run.work = run.work.then(() => this.carryOut(run, call));
  }

  /** Never rejects. */
  private async carryOut(run: Run, call: Extract<AgentToMain, { type: "tool-call" }>): Promise<void> {
    if (run.over || run.tools === null) {
      return;
    }
    try {
      const { step, ok, content, image } = await run.tools.execute(call.name, call.args);
      run.conversation.steps.push(step);
      run.throwIfOver(); // The end of the run saves the step.
      // Before the answer: if this fails, the agent never sees what an account's page said.
      await this.keep(run.conversation);
      this.send(run, { type: "tool-result", callId: call.callId, ok, content, image });
      this.notify();
    } catch (error) {
      if (!(error instanceof StoppedError)) {
        this.finish(run, failureOf(error), true);
      }
    }
  }

  private async keep(conversation: Conversation): Promise<void> {
    try {
      await this.deps.files.save(conversation);
    } catch (cause) {
      throw cause instanceof AgentFilesError ? cause : new AgentFilesError(NOT_SAVED, { cause });
    }
  }

  private send(run: Run, message: MainToAgent): void {
    if (!run.over) {
      run.link?.send(message);
    }
  }

  /** Ends a run, once. `tell`: the agent process may still be working on it. */
  private finish(run: Run, error: string | null, tell: boolean): void {
    if (run.over) {
      return;
    }
    run.finish();
    this.current = null;
    this.error = error;
    if (run.isReplay) {
      this.previous = run.work;
    } else if (run.started) {
      const { conversation } = run;
      // After the action in progress, if any: it cannot be taken back, so it is recorded.
      this.previous = run.work
        .then(() => this.keep(conversation))
        .then(() => {
          // What the action under way did is only now in the conversation.
          if (this.conversation === conversation) {
            this.notify();
          }
        })
        .catch((cause: unknown) => {
          if (this.current === null && this.conversation === conversation) {
            this.error ??= failureOf(cause);
            this.notify();
          }
        });
    }
    if (tell && run.link !== null) {
      try {
        run.link.send({ type: "stop", runId: run.id });
      } catch {
        // The process is gone, which is what was wanted.
      }
    }
    this.notify();
  }

  private notify(): void {
    this.deps.changed(this.state());
  }
}

function countTokens({ tokens }: Conversation, { input, output }: { readonly input: number; readonly output: number }): void {
  tokens.input = Math.min(tokens.input + input, Number.MAX_SAFE_INTEGER);
  tokens.output = Math.min(tokens.output + output, Number.MAX_SAFE_INTEGER);
}

/** What the user asked for last, on one line. */
function titleOf({ messages }: Conversation): string {
  const text = messages.findLast(({ role }) => role === "user")?.text ?? "";
  return clipText(text.replace(/[\s\p{Cc}]+/gu, " ").trim(), MAX_TITLE_CHARS);
}

/** What the coordinator refused. `message` is shown to the user. */
export class CoordinatorError extends Error {}

function failureOf(error: unknown): string {
  if (error instanceof TabClosedError) {
    return "The agent's tab was closed, so the task was stopped.";
  }
  return error instanceof AgentFilesError ? error.message : FAILED;
}
