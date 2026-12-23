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
  readonly facts: ActionFacts;
  readonly reason: AskReason;
  /** An "Always" is being saved. */
  saving: boolean;
}

export interface PendingQuestion extends Waiting<string> {
  readonly id: string;
  readonly text: string;
}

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
    const request = requestFor(globalThis.crypto.randomUUID(), call, look, reason, { rulesWork: this.rulesWork(), mayBeDone, within: this.within });
    const { facts } = look;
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
