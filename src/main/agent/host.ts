/**
 * Starts the agent process and speaks with it. What it sends is checked here; a message that makes
 * no sense ends the process, and so the run, rather than leaving a task that waits for ever.
 */

import { join } from "node:path";
import type { ForkOptions } from "electron";
import { type AgentToMain, type MainToAgent, parseAgentToMain } from "../../shared/agent-protocol";
import type { AgentLink } from "./coordinator";

/** The part of Electron's `UtilityProcess` used. */
export interface AgentProcess {
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: () => void): unknown;
}

export interface HostDeps {
  /** `utilityProcess.fork`. */
  readonly fork: (path: string, args: string[], options: ForkOptions) => AgentProcess;
  readonly isPackaged: boolean;
  readonly env: NodeJS.ProcessEnv;
}

const ENTRY = join(__dirname, "..", "..", "agent", "main.js");

/** Keeps at most one agent process, started when it is first needed. */
export class AgentHost {
  private current: ProcessLink | null = null;

  constructor(private readonly deps: HostDeps) {}

  /** The live process, or a new one. */
  link(): AgentLink {
    if (this.current?.ended !== false) {
      this.current = new ProcessLink(this.deps.fork(ENTRY, [], this.options()));
    }
    return this.current;
  }

  /** Ends the process, at the latest when the browser quits. */
  stop(): void {
    this.current?.end();
  }

  private options(): ForkOptions {
    const env = { ...this.deps.env };
    if (this.deps.isPackaged) {
      // It replaces the model by a script: for tests only.
      delete env.CHIPPER_FAKE_MODEL;
    }
    // No output: a library may print what it was given, which is keys and page content.
    return { env, stdio: "ignore", serviceName: "Chipper Agent" };
  }
}

class ProcessLink implements AgentLink {
  ended = false;
  private readonly messageListeners: ((message: AgentToMain) => void)[] = [];
  private readonly exitListeners: (() => void)[] = [];

  constructor(private readonly process: AgentProcess) {
    process.on("message", (raw) => {
      this.receive(raw);
    });
    process.on("exit", () => {
      this.end();
    });
  }

  send(message: MainToAgent): void {
    if (this.ended) {
      throw new Error("the agent process has ended");
    }
    this.process.postMessage(message);
    if (message.type === "stop") {
      // A request to the model may stay open after the stop. The next task gets a new process.
      this.end();
    }
  }

  onMessage(listener: (message: AgentToMain) => void): void {
    this.messageListeners.push(listener);
  }

  onExit(listener: () => void): void {
    this.exitListeners.push(listener);
  }

  /** Told at once: from here on nothing the process sends counts. */
  end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.process.kill();
    for (const listener of this.exitListeners) {
      listener();
    }
  }

  private receive(raw: unknown): void {
    if (this.ended) {
      return;
    }
    let message: AgentToMain;
    try {
      message = parseAgentToMain(raw);
    } catch {
      this.end();
      return;
    }
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }
}
