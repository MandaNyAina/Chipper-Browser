/**
 * What is asked of the agent process besides a task: whether the model answers, and how to clean up
 * a recorded task. Each gets one answer, and nothing it says is ever carried out.
 */

import type { AgentToMain, MainToAgent } from "../../shared/agent-protocol";
import type { AgentLink } from "./coordinator";

type AsideMessage = Extract<MainToAgent, { type: "test" | "cleanup" }>;
export type AsideAnswer = Extract<AgentToMain, { type: "done" | "cleaned" | "error" }>;
export type Usage = Extract<AgentToMain, { type: "usage" }>;

interface Aside {
  readonly link: AgentLink;
  readonly used: (usage: Usage) => void;
  readonly settle: (answer: AsideAnswer) => void;
}

export class Asides {
  private readonly waiting = new Map<string, Aside>();

  constructor(private readonly connect: () => AgentLink) {}

  /** Never rejects: a failure is an `error`. */
  async ask(messageOf: (runId: string) => AsideMessage, timeoutMs: number, used: (usage: Usage) => void = () => undefined): Promise<AsideAnswer> {
    const runId = globalThis.crypto.randomUUID();
    const failed = (message: string): AsideAnswer => ({ type: "error", runId, message });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<AsideAnswer>((settle) => {
        const link = this.connect();
        this.waiting.set(runId, { link, used, settle });
        timer = setTimeout(() => {
          settle(failed("The agent did not answer in time."));
        }, timeoutMs);
        link.send(messageOf(runId));
      });
    } catch {
      return failed("The agent could not be started.");
    } finally {
      clearTimeout(timer);
      this.waiting.delete(runId);
    }
  }

  /** Whether the message was for one of these. */
  receive(link: AgentLink, message: AgentToMain): boolean {
    const aside = this.waiting.get(message.runId);
    if (aside?.link !== link) {
      return false;
    }
    if (message.type === "usage") {
      aside.used(message);
    } else if (message.type !== "tool-call") {
      aside.settle(message);
    }
    return true;
  }

  /** The process is gone. */
  lost(link: AgentLink, reason: string): void {
    for (const [runId, aside] of this.waiting) {
      if (aside.link === link) {
        aside.settle({ type: "error", runId, message: reason });
      }
    }
  }
}
