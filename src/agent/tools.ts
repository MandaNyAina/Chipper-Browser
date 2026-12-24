/**
 * The browser tools given to the model. None of them does anything here: each one posts a
 * `tool-call` to the main process, which decides, and waits for the `tool-result`.
 */

import { randomUUID } from "node:crypto";
import { type StructuredTool, tool } from "langchain";
import { type AgentToMain, type MainToAgent, parseAgentToMain, ProtocolError, TOOL_NAMES, type ToolName } from "../shared/agent-protocol";
import { SPECS } from "../shared/tool-specs";

export type ToolResult = Extract<MainToAgent, { type: "tool-result" }>;

type ToolOutput = string | { type: "image"; data: string; mimeType: string }[];

/** The tool calls of one run that are waiting for the main process. */
export class Calls {
  private readonly waiting = new Map<string, (result: ToolResult) => void>();
  private previous: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly runId: string,
    private readonly post: (message: AgentToMain) => void,
    private readonly signal: AbortSignal,
  ) {}

  resolve(result: ToolResult): void {
    this.waiting.get(result.callId)?.(result);
    this.waiting.delete(result.callId);
  }

  /** One call at a time, even when the model asks for several: they act on the same tab. */
  run(name: ToolName, args: Record<string, unknown>): Promise<ToolOutput> {
    const next = this.previous.then(() => this.send(name, args));
    this.previous = next.catch(() => undefined);
    return next;
  }

  private async send(name: ToolName, args: Record<string, unknown>): Promise<ToolOutput> {
    this.signal.throwIfAborted();
    const callId = randomUUID();
    let message: AgentToMain;
    try {
      // The checks of the main process: a call it would drop must not be waited for.
      message = parseAgentToMain({ type: "tool-call", runId: this.runId, callId, name, args });
    } catch (error) {
      if (error instanceof ProtocolError) {
        return `Error: the call was not sent (${error.message}).`;
      }
      throw error;
    }
    const result = await new Promise<ToolResult>((resolve, reject) => {
      const abort = (): void => {
        this.waiting.delete(callId);
        reject(new Error("stopped"));
      };
      this.signal.addEventListener("abort", abort, { once: true });
      this.waiting.set(callId, (answer) => {
        this.signal.removeEventListener("abort", abort);
        resolve(answer);
      });
      this.post(message);
    });
    if (!result.ok) {
      return `Error: ${result.content}`;
    }
    return result.image === null ? result.content : [{ type: "image", data: result.image, mimeType: "image/png" }];
  }
}

/** `screenshot` is left out for a model that cannot read images. */
export function browserTools(calls: Calls, vision: boolean): StructuredTool[] {
  return TOOL_NAMES.filter((name) => vision || name !== "screenshot").map((name) =>
    tool((args: Record<string, unknown>) => calls.run(name, args), { name, ...SPECS[name] }),
  );
}
