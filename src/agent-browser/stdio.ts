/**
 * The standard input and output as one connection of MCP. The first line may give the test accounts;
 * all the others are messages. They wait until the application is ready.
 */

import type { Readable, Writable } from "node:stream";
import { lineReader, McpConnection, type McpOffer } from "../main/mcp/connection";
import { type Accounts, parseAccounts } from "../shared/preview-accounts";
import { LaunchError } from "../shared/preview-launch";

export interface StdioDeps {
  readonly input: Readable;
  readonly output: Writable;
  /** The other end closed, or sends what cannot be read: the application is to quit. */
  readonly ended: () => void;
  /** The first line is not what it must be. */
  readonly failed: (error: LaunchError) => void;
}

export class Stdio {
  /** The test accounts, known at the first line. */
  readonly accounts: Promise<Accounts>;
  private connection: McpConnection | null = null;
  private waiting: string[] = [];
  private isOpen = true;

  constructor(private readonly deps: StdioDeps) {
    const { input, output, ended, failed } = deps;
    let know: (accounts: Accounts) => void = () => undefined;
    this.accounts = new Promise((resolve) => {
      know = resolve;
    });
    let isFirst = true;
    const line = (text: string): void => {
      if (isFirst) {
        isFirst = false;
        let accounts: Accounts | null;
        try {
          accounts = parseAccounts(text);
        } catch (error) {
          this.isOpen = false;
          failed(error instanceof LaunchError ? error : new LaunchError("standard input: the first line cannot be read"));
          return;
        }
        know(accounts ?? new Map());
        if (accounts !== null) {
          return;
        }
      }
      if (!this.isOpen) {
        return;
      }
      if (this.connection === null) {
        this.waiting.push(text);
      } else {
        this.connection.receive(text);
      }
    };
    const end = (): void => {
      this.isOpen = false;
      ended();
    };
    input.on("data", lineReader(line, end));
    input.on("end", end);
    input.on("error", end);
    output.on("error", end); // Nobody reads the answers any more.
  }

  open(offer: McpOffer): void {
    this.connection = new McpConnection(offer, (text) => {
      if (this.deps.output.writable) {
        this.deps.output.write(text);
      }
    });
    for (const text of this.waiting.splice(0)) {
      this.connection.receive(text);
    }
  }

  /** Reads nothing more. The calls under way are answered with `reason`, if there is one. */
  close(reason: string | null): void {
    this.isOpen = false;
    if (reason !== null) {
      this.connection?.abandon(reason);
    }
  }

  /** Settles once what was answered has left. */
  flushed(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.deps.output.writable) {
        resolve();
        return;
      }
      this.deps.output.write("", () => {
        resolve();
      });
    });
  }
}
