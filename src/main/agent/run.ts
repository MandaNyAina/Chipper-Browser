/**
 * One task of the agent, or one replay of a library entry, from the user's request to its end: what
 * it waits for, and that it ended.
 */

import type { ActionFacts, AskReason, Conversation } from "../../shared/agent-types";
import type { AgentLink } from "./coordinator";
import { type AgentTab, type RunControl, StoppedError, type Takeover } from "./gate";
import { type Action, type ApprovalRequest, type EntryProgress, type Look, requestFor } from "./look";
import type { ToolRunner } from "./tool-runner";

interface Waiting<T> {
  settle(value: T): void;
}

export interface PendingApproval extends Waiting<boolean> {
  readonly request: ApprovalRequest;
  /** `null`: not an action of a page, so it cannot be answered with "Always". */
  readonly facts: ActionFacts | null;
  readonly reason: AskReason | null;
  /** An "Always" is being saved. */
  saving: boolean;
}

export interface PendingQuestion extends Waiting<string> {
  readonly id: string;
  readonly text: string;
}

/** Of a run that a program connected over MCP drives. */
export interface ExternalRun {
  /** Its tab, apart from that of an entry it replays. */
  tab(): AgentTab | null;
  stop(): void;
}

/** A question of the browser that is not about an action of a page. */
export type Consent = Pick<ApprovalRequest, "reason" | "action" | "site" | "context">;

export class Run implements RunControl {
  readonly id = globalThis.crypto.randomUUID();
  /** `null` while the run starts. */
  link: AgentLink | null = null;
  tools: ToolRunner | null = null;
  calls = 0;
  /** The tab of the entry being replayed, by itself or within a task. That of a task is the conversation's. */
  tab: AgentTab | null = null;
  /** The entry that this task runs now, told on what it asks. */
  within: EntryProgress | null = null;
  /** The tool calls so far, one after the other. Never rejects. */
  work: Promise<void> = Promise.resolve();
  approval: PendingApproval | null = null;
  asked: PendingQuestion | null = null;
  readonly doubted: ActionFacts[] = [];
  external: ExternalRun | null = null;
  /** Told on every question, before the rest. */
  readonly preface: string[] = [];
  /** The program no longer waits for the call under way: whatever it would ask is refused. */
  cancelled = false;
  readonly readAccounts = new Set<string>();
  private stored: Conversation | null = null;
  private readonly end = new AbortController();
  private paused = false;
  private readonly taken: Takeover[] = [];
  private readonly onResume = new Set<() => void>();

  constructor(
    /** The conversation it continues, or `null` for a new one. */
    readonly conversationId: string | null,
    private readonly rulesWork: () => boolean,
    private readonly changed: () => void,
    /** Its conversation is then only a list of the sites visited and read, never shown nor saved. */
    readonly isReplay = false,
    /** The user chose that this task asks nothing: every approval of an action is a Yes. */
    private readonly bypasses: () => boolean = () => false,
  ) {}

  get conversation(): Conversation {
    if (this.stored === null) {
      throw new StoppedError();
    }
    return this.stored;
  }

  set conversation(conversation: Conversation) {
    this.stored = conversation;
  }

  get started(): boolean {
    return this.stored !== null;
  }

  get over(): boolean {
    return this.end.signal.aborted;
  }

  /** Ends every wait. What was asked of the user is thrown away: a late answer does nothing. */
  finish(): void {
    this.end.abort();
    this.approval = null;
    this.asked = null;
  }

  get signal(): AbortSignal {
    return this.end.signal;
  }

  throwIfOver(): void {
    if (this.over) {
      throw new StoppedError();
    }
  }

  isPaused(): boolean {
    return this.paused;
  }

  get takeovers(): readonly Takeover[] {
    return this.taken;
  }

  /** The user is using the tab, which showed `url`; `null` when that is not known. */
  pause(url: string | null): void {
    this.paused = true;
    this.taken.push({ url, at: Date.now() });
  }

  resume(): void {
    this.paused = false;
    for (const wake of [...this.onResume]) {
      wake();
    }
  }

  async resumed(): Promise<void> {
    this.throwIfOver();
    while (this.paused) {
      let wake = (): void => undefined;
      try {
        await this.wait<undefined>((resolve) => {
          wake = () => {
            resolve(undefined);
          };
          this.onResume.add(wake);
        });
      } finally {
        this.onResume.delete(wake);
      }
    }
  }

  async sleep(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await this.wait<undefined>((resolve) => {
        timer = setTimeout(resolve, ms, undefined);
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async approve(call: Action, look: Look, reason: AskReason, mayBeDone: boolean): Promise<boolean> {
    if (this.bypasses() && !this.cancelled) {
      this.throwIfOver();
      return true;
    }
    const request = requestFor(globalThis.crypto.randomUUID(), call, look, reason, { rulesWork: this.rulesWork(), mayBeDone, within: this.within });
    return this.ask({ ...request, context: [...this.preface, ...request.context] }, look.facts, reason);
  }

  /** A Yes or a No, never an "Always". */
  confirm(consent: Consent): Promise<boolean> {
    const request: ApprovalRequest = {
      ...consent,
      context: [...this.preface, ...consent.context],
      id: globalThis.crypto.randomUUID(),
      label: "",
      canRemember: false,
      needsMaximum: false,
      covers: [],
      total: null,
      request: null,
    };
    return this.ask(request, null, null);
  }

  private async ask(request: ApprovalRequest, facts: ActionFacts | null, reason: AskReason | null): Promise<boolean> {
    if (this.cancelled) {
      return false;
    }
    try {
      return await this.wait<boolean>((settle) => {
        this.approval = { request, facts, reason, saving: false, settle };
        this.changed();
      });
    } finally {
      this.approval = null;
      this.changed();
    }
  }

  async question(text: string): Promise<string> {
    if (this.cancelled) {
      return "";
    }
    try {
      return await this.wait<string>((settle) => {
        this.asked = { id: globalThis.crypto.randomUUID(), text, settle };
        this.changed();
      });
    } finally {
      this.asked = null;
      this.changed();
    }
  }

  /** A wait that the end of the run breaks, even when it was settled just before. */
  private async wait<T>(begin: (resolve: (value: T) => void) => void): Promise<T> {
    this.throwIfOver();
    const { signal } = this.end;
    let stop = (): void => undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        stop = () => {
          reject(new StoppedError());
        };
        signal.addEventListener("abort", stop, { once: true });
        begin(resolve);
      });
    } finally {
      signal.removeEventListener("abort", stop);
      this.throwIfOver();
    }
  }
}
