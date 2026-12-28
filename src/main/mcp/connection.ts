/**
 * One connection of an MCP client: JSON-RPC, one message a line, over whatever carries the lines (a
 * socket in the everyday browser, the standard input and output in Chipper Agent Browser). What the
 * client is offered, and the session that does it, are given.
 */

import { randomUUID } from "node:crypto";
import { ProtocolError } from "../../shared/agent-protocol";
import { elicitationFor, elicitedChoice, framed, type GuideTopic, MAX_LINE_BYTES, type McpCall, type McpTool, negotiatedVersion, parseLine, type RpcId } from "../../shared/mcp";
import type { ExternalSession } from "../agent/external";
import type { ApprovalRequest } from "../agent/look";

export type McpSession = Pick<ExternalSession, "call" | "cancel" | "stop" | "watch" | "answer">;

/** What a client is offered. */
export interface McpOffer {
  readonly name: string;
  readonly version: string;
  readonly instructions: string;
  readonly tools: () => readonly McpTool[];
  /** Throws {@link ProtocolError}. */
  readonly parse: (name: unknown, args: unknown) => McpCall;
  /** Our own words. */
  readonly guide: (topic: GuideTopic) => string | Promise<string>;
  /** A new session in the browser, for a connection that asks something of it. */
  readonly session: () => McpSession;
  /** Whether the user wants to answer approvals in the connected program too. */
  readonly asksInProgram: () => boolean;
  /** A second `initialize` is refused: the connection is one session, from start to end. */
  readonly isSingle?: true;
}

/** Of one connection, waiting for their answer. */
const MAX_PENDING = 16;

/** Cuts what comes in lines. `tooLong` is told once, for a line over {@link MAX_LINE_BYTES}; nothing is read after. */
export function lineReader(line: (text: string) => void, tooLong: () => void): (data: Buffer) => void {
  let chunks: Buffer[] = [];
  let size = 0;
  let isOver = false;
  const end = (): void => {
    isOver = true;
    chunks = [];
    tooLong();
  };
  return (data) => {
    let rest = data;
    for (let at = rest.indexOf(10); at !== -1 && !isOver; at = rest.indexOf(10)) {
      const whole = Buffer.concat([...chunks, rest.subarray(0, at)]);
      rest = rest.subarray(at + 1);
      chunks = [];
      size = 0;
      if (whole.length > MAX_LINE_BYTES) {
        end();
        return;
      }
      line(whole.toString("utf8"));
    }
    if (isOver) {
      return;
    }
    size += rest.length;
    if (size > MAX_LINE_BYTES) {
      end();
      return;
    }
    chunks.push(rest);
  };
}

export class McpConnection {
  private readonly marker = randomUUID().slice(0, 8);
  private isInitialized = false;
  /** The client can put a question to its user. */
  private canAsk = false;
  /** The question put to it and not yet answered: its id there, and the approval it is about. */
  private asking: { readonly id: string; readonly requestId: string } | null = null;
  private asked = 0;
  private session: McpSession | null = null;
  /** The calls not answered yet. Each is an object of its own: a client may use an id twice. */
  private readonly pending = new Set<{ readonly id: RpcId }>();

  constructor(
    private readonly offer: McpOffer,
    /** Sends a line. Does nothing once the other end is gone. */
    private readonly write: (line: string) => void,
  ) {}

  /** The other end is gone, or is to go. */
  stop(): void {
    this.session?.stop();
  }

  /** Answers every call under way with `reason`: whatever they end with is not told any more. */
  abandon(reason: string): void {
    for (const call of [...this.pending]) {
      this.pending.delete(call);
      this.result(call.id, reason, true);
    }
  }

  receive(line: string): void {
    const incoming = parseLine(line);
    switch (incoming.type) {
      case "ignore":
        return;
      case "invalid":
        this.fail(incoming.id, incoming.code, incoming.message);
        return;
      case "notification": {
        const { requestId } = incoming.params;
        if (incoming.method === "notifications/cancelled" && (typeof requestId === "string" || typeof requestId === "number")) {
          this.session?.cancel(requestId);
        }
        return;
      }
      case "response": {
        const { asking, session } = this;
        if (asking?.id !== incoming.id) {
          return;
        }
        const choice = elicitedChoice(incoming.result);
        if (choice !== null && this.offer.asksInProgram()) {
          this.asking = null; // Answered: nothing to take back.
          session?.answer(asking.requestId, choice);
        }
        return;
      }
      case "request":
        this.answer(incoming.id, incoming.method, incoming.params);
    }
  }

  private send(message: object): void {
    this.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private fail(id: RpcId | null, code: number, message: string): void {
    this.send({ id, error: { code, message } });
  }

  private answer(id: RpcId, method: string, params: Readonly<Record<string, unknown>>): void {
    if (method === "initialize") {
      if (this.isInitialized && this.offer.isSingle === true) {
        this.fail(id, -32600, "already initialized: this connection is one session");
        return;
      }
      this.isInitialized = true;
      const { capabilities } = params as { capabilities?: { elicitation?: unknown } };
      this.canAsk = typeof capabilities?.elicitation === "object" && capabilities.elicitation !== null;
      this.send({
        id,
        result: {
          protocolVersion: negotiatedVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: this.offer.name, version: this.offer.version },
          instructions: this.offer.instructions,
        },
      });
    } else if (method === "ping") {
      this.send({ id, result: {} });
    } else if (!this.isInitialized) {
      this.fail(id, -32002, "send initialize first");
    } else if (method === "tools/list") {
      this.send({ id, result: { tools: this.offer.tools() } });
    } else if (method === "tools/call") {
      void this.call(id, params).catch(() => {
        this.fail(id, -32603, "internal error");
      });
    } else {
      this.fail(id, -32601, "unknown method");
    }
  }

  private result(id: RpcId, text: string, isError: boolean, image: string | null = null): void {
    const content = [{ type: "text", text }, ...(image === null ? [] : [{ type: "image", data: image, mimeType: "image/png" }])];
    this.send({ id, result: { content, isError } });
  }

  private async call(id: RpcId, params: Readonly<Record<string, unknown>>): Promise<void> {
    let call: McpCall;
    try {
      call = this.offer.parse(params.name, params.arguments);
    } catch (error) {
      this.result(id, error instanceof ProtocolError ? error.message : "the call is not valid", true);
      return;
    }
    if (call.kind === "guide") {
      // Our own words, not framed: they are instructions.
      this.result(id, await this.offer.guide(call.topic), false);
      return;
    }
    if (this.pending.size >= MAX_PENDING) {
      this.result(id, "too many calls are waiting", true);
      return;
    }
    this.session ??= this.openSession();
    const waiting = { id };
    this.pending.add(waiting);
    try {
      const { ok, content, image } = await this.session.call(id, call);
      if (this.pending.has(waiting)) {
        this.result(id, framed(content, this.marker), !ok, image);
      }
    } finally {
      this.pending.delete(waiting);
    }
  }

  private openSession(): McpSession {
    const session = this.offer.session();
    session.watch((asked) => {
      this.ask(asked);
    });
    return session;
  }

  /** Puts an approval to the user of the client, and takes it back once it no longer waits. */
  private ask(asked: ApprovalRequest | null): void {
    const { asking } = this;
    if (asked !== null && asking?.requestId === asked.id) {
      return;
    }
    if (asking !== null) {
      this.asking = null;
      this.send({ method: "notifications/cancelled", params: { requestId: asking.id } });
    }
    if (asked === null || !this.canAsk || !this.offer.asksInProgram()) {
      return;
    }
    const params = elicitationFor(asked);
    if (params === null) {
      return;
    }
    this.asked += 1;
    const id = `chipper-${String(this.asked)}`;
    this.asking = { id, requestId: asked.id };
    this.send({ id, method: "elicitation/create", params });
  }
}
