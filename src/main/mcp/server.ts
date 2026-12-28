/**
 * The MCP server: JSON-RPC, one message a line, on a unix socket in a folder of the profile that
 * only this macOS user can enter. No network port, so no web page can reach it. It runs only while
 * the setting is on. A client is given a stdio bridge by `nc -U` (see `shared/mcp`).
 */

import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { ProtocolError } from "../../shared/agent-protocol";
import { elicitationFor, elicitedChoice, framed, GUIDES, INSTRUCTIONS, MAX_LINE_BYTES, mcpTools, negotiatedVersion, parseLine, parseMcpCall, type McpCall, type RpcId } from "../../shared/mcp";
import type { ExternalSession } from "../agent/external";
import type { ApprovalRequest } from "../agent/look";
import { serialQueue } from "../fs-util";

export type McpSession = Pick<ExternalSession, "call" | "cancel" | "stop" | "watch" | "answer">;

export interface McpDeps {
  /** A folder of its own for the socket. */
  readonly dir: string;
  readonly version: string;
  readonly skillsDir: string;
  /** A new session in the browser, for a connection that asks something of it. */
  readonly session: () => McpSession;
  /** Whether the user wants to answer approvals in the connected program too. */
  readonly asksInProgram: () => boolean;
  /** Logs a message that carries no user data. */
  readonly log: (message: string) => void;
}

const MAX_CONNECTIONS = 4;
/** Of one connection, waiting for their answer. */
const MAX_PENDING = 16;
/** What macOS takes as the path of a socket. */
const MAX_PATH_BYTES = 103;

const CANNOT = "The MCP server could not start";

interface Connection {
  readonly socket: Socket;
  readonly marker: string;
  initialized: boolean;
  /** The client can put a question to its user. */
  canAsk: boolean;
  /** The question put to it and not yet answered: its id there, and the approval it is about. */
  asking: { readonly id: string; readonly requestId: string } | null;
  asked: number;
  session: McpSession | null;
  pending: number;
}

export class McpServer {
  readonly socketPath: string;
  /** Why it does not run although it was asked to. */
  problem: string | null = null;
  private server: Server | null = null;
  private readonly connections = new Set<Connection>();
  private readonly queue = serialQueue();

  constructor(private readonly deps: McpDeps) {
    this.socketPath = join(deps.dir, "chipper.sock");
  }

  /** Starts or stops it. Never rejects. */
  set(enabled: boolean): Promise<void> {
    return this.queue(async () => {
      if (!enabled) {
        await this.close();
        this.problem = null;
      } else if (this.server === null) {
        try {
          await this.listen();
          this.problem = null;
        } catch (error) {
          this.problem = error instanceof SetupError ? `${CANNOT}: ${error.message}.` : `${CANNOT}.`;
          this.deps.log("mcp: the server could not start");
        }
      }
    });
  }

  private async listen(): Promise<void> {
    if (Buffer.byteLength(this.socketPath) > MAX_PATH_BYTES) {
      throw new SetupError("the path of the profile folder is too long for a socket");
    }
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    const folder = await lstat(this.deps.dir);
    if (!folder.isDirectory() || folder.uid !== process.getuid?.()) {
      throw new SetupError("its folder is not a folder of yours");
    }
    await chmod(this.deps.dir, 0o700);
    // What a run that was killed left. Anything else there is the user's.
    const left = await lstat(this.socketPath).catch(() => null);
    if (left !== null) {
      if (!left.isSocket()) {
        throw new SetupError("something else holds the name of its socket");
      }
      await unlink(this.socketPath);
    }
    const server = createServer((socket) => {
      this.accept(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", () => {
      this.deps.log("mcp: the server failed");
    });
    this.server = server;
    // The folder already keeps others out.
    await chmod(this.socketPath, 0o600);
  }

  private async close(): Promise<void> {
    const { server } = this;
    this.server = null;
    if (server === null) {
      return;
    }
    const closed = new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    for (const connection of this.connections) {
      // At once, not when the socket says it is closed.
      connection.session?.stop();
      connection.socket.destroy();
    }
    await closed;
    await unlink(this.socketPath).catch(() => undefined);
  }

  private accept(socket: Socket): void {
    socket.on("error", () => undefined); // Told by `close`.
    if (this.connections.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    const connection: Connection = { socket, marker: randomUUID().slice(0, 8), initialized: false, canAsk: false, asking: null, asked: 0, session: null, pending: 0 };
    this.connections.add(connection);
    let chunks: Buffer[] = [];
    let size = 0;
    socket.on("data", (data: Buffer) => {
      let rest = data;
      for (let end = rest.indexOf(10); end !== -1; end = rest.indexOf(10)) {
        const line = Buffer.concat([...chunks, rest.subarray(0, end)]);
        rest = rest.subarray(end + 1);
        chunks = [];
        size = 0;
        if (line.length > MAX_LINE_BYTES || socket.destroyed) {
          socket.destroy();
          return;
        }
        this.receive(connection, line.toString("utf8"));
      }
      size += rest.length;
      if (size > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      chunks.push(rest);
    });
    socket.on("close", () => {
      this.connections.delete(connection);
      connection.session?.stop();
    });
  }

  private send({ socket }: Connection, message: object): void {
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  }

  private fail(connection: Connection, id: RpcId | null, code: number, message: string): void {
    this.send(connection, { id, error: { code, message } });
  }

  private receive(connection: Connection, line: string): void {
    const incoming = parseLine(line);
    switch (incoming.type) {
      case "ignore":
        return;
      case "invalid":
        this.fail(connection, incoming.id, incoming.code, incoming.message);
        return;
      case "notification": {
        const { requestId } = incoming.params;
        if (incoming.method === "notifications/cancelled" && (typeof requestId === "string" || typeof requestId === "number")) {
          connection.session?.cancel(requestId);
        }
        return;
      }
      case "response": {
        const { asking, session } = connection;
        if (asking?.id !== incoming.id) {
          return;
        }
        const choice = elicitedChoice(incoming.result);
        if (choice !== null && this.deps.asksInProgram()) {
          connection.asking = null; // Answered: nothing to take back.
          session?.answer(asking.requestId, choice);
        }
        return;
      }
      case "request":
        this.answer(connection, incoming.id, incoming.method, incoming.params);
    }
  }

  private answer(connection: Connection, id: RpcId, method: string, params: Readonly<Record<string, unknown>>): void {
    if (method === "initialize") {
      connection.initialized = true;
      const { capabilities } = params as { capabilities?: { elicitation?: unknown } };
      connection.canAsk = typeof capabilities?.elicitation === "object" && capabilities.elicitation !== null;
      this.send(connection, {
        id,
        result: {
          protocolVersion: negotiatedVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: "chipper-browser", version: this.deps.version },
          instructions: INSTRUCTIONS,
        },
      });
    } else if (method === "ping") {
      this.send(connection, { id, result: {} });
    } else if (!connection.initialized) {
      this.fail(connection, id, -32002, "send initialize first");
    } else if (method === "tools/list") {
      this.send(connection, { id, result: { tools: mcpTools() } });
    } else if (method === "tools/call") {
      void this.call(connection, id, params).catch(() => {
        this.fail(connection, id, -32603, "internal error");
      });
    } else {
      this.fail(connection, id, -32601, "unknown method");
    }
  }

  private result(connection: Connection, id: RpcId, text: string, isError: boolean, image: string | null = null): void {
    const content = [{ type: "text", text }, ...(image === null ? [] : [{ type: "image", data: image, mimeType: "image/png" }])];
    this.send(connection, { id, result: { content, isError } });
  }

  private async call(connection: Connection, id: RpcId, params: Readonly<Record<string, unknown>>): Promise<void> {
    let call: McpCall;
    try {
      call = parseMcpCall(params.name, params.arguments);
    } catch (error) {
      this.result(connection, id, error instanceof ProtocolError ? error.message : "the call is not valid", true);
      return;
    }
    if (call.kind === "guide") {
      // Our own words, not framed: they are instructions.
      const text = call.topic === "testing" ? GUIDES.testing : await this.requestsGuide();
      this.result(connection, id, text, false);
      return;
    }
    if (connection.pending >= MAX_PENDING) {
      this.result(connection, id, "too many calls are waiting", true);
      return;
    }
    connection.session ??= this.openSession(connection);
    connection.pending += 1;
    try {
      const { ok, content, image } = await connection.session.call(id, call);
      this.result(connection, id, framed(content, connection.marker), !ok, image);
    } finally {
      connection.pending -= 1;
    }
  }

  private openSession(connection: Connection): McpSession {
    const session = this.deps.session();
    session.watch((asked) => {
      this.ask(connection, asked);
    });
    return session;
  }

  /** Puts an approval to the user of the client, and takes it back once it no longer waits. */
  private ask(connection: Connection, asked: ApprovalRequest | null): void {
    const { asking } = connection;
    if (asked !== null && asking?.requestId === asked.id) {
      return;
    }
    if (asking !== null) {
      connection.asking = null;
      this.send(connection, { method: "notifications/cancelled", params: { requestId: asking.id } });
    }
    if (asked === null || !connection.canAsk || !this.deps.asksInProgram()) {
      return;
    }
    const params = elicitationFor(asked);
    if (params === null) {
      return;
    }
    connection.asked += 1;
    const id = `chipper-${String(connection.asked)}`;
    connection.asking = { id, requestId: asked.id };
    this.send(connection, { id, method: "elicitation/create", params });
  }

  /** The skill of the Ask agent, which the tools are the same as. */
  private async requestsGuide(): Promise<string> {
    const skill = await readFile(join(this.deps.skillsDir, "xhr-request-scrap", "SKILL.md"), "utf8");
    return `Written for the built-in agent: here, ask_user asks the user in the browser, and save_entry saves (kind "action"; show_recording shows the clicks that can be saved as their request).\n\n${skill}`;
  }
}

class SetupError extends Error {}
