/**
 * The MCP server: JSON-RPC, one message a line, on a unix socket in a folder of the profile that
 * only this macOS user can enter. No network port, so no web page can reach it. It runs only while
 * the setting is on. A client is given a stdio bridge by `nc -U` (see `shared/mcp`).
 */

import { chmod, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { GUIDES, INSTRUCTIONS, mcpTools, parseMcpCall } from "../../shared/mcp";
import { serialQueue } from "../fs-util";
import { lineReader, McpConnection, type McpOffer, type McpSession } from "./connection";

export type { McpSession } from "./connection";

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
/** What macOS takes as the path of a socket. */
const MAX_PATH_BYTES = 103;

const CANNOT = "The MCP server could not start";

export class McpServer {
  readonly socketPath: string;
  /** Why it does not run although it was asked to. */
  problem: string | null = null;
  private server: Server | null = null;
  private readonly connections = new Map<McpConnection, Socket>();
  private readonly offer: McpOffer;
  private readonly queue = serialQueue();

  constructor(private readonly deps: McpDeps) {
    this.socketPath = join(deps.dir, "chipper.sock");
    this.offer = {
      name: "chipper-browser",
      version: deps.version,
      instructions: INSTRUCTIONS,
      tools: mcpTools,
      parse: parseMcpCall,
      guide: (topic) => (topic === "testing" ? GUIDES.testing : this.requestsGuide()),
      session: deps.session,
      asksInProgram: deps.asksInProgram,
    };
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
    // No owner to check a folder against, and no netcat to reach a socket with.
    if (process.platform === "win32") {
      throw new SetupError("it is not available on Windows yet");
    }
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
    for (const [connection, socket] of this.connections) {
      // At once, not when the socket says it is closed.
      connection.stop();
      socket.destroy();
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
    const connection = new McpConnection(this.offer, (line) => {
      if (!socket.destroyed) {
        socket.write(line);
      }
    });
    this.connections.set(connection, socket);
    const read = lineReader(
      (line) => {
        if (!socket.destroyed) {
          connection.receive(line);
        }
      },
      () => {
        socket.destroy();
      },
    );
    socket.on("data", read);
    socket.on("close", () => {
      this.connections.delete(connection);
      connection.stop();
    });
  }

  /** The skill of the Ask agent, which the tools are the same as. */
  private async requestsGuide(): Promise<string> {
    const skill = await readFile(join(this.deps.skillsDir, "xhr-request-scrap", "SKILL.md"), "utf8");
    return `Written for the built-in agent: here, ask_user asks the user in the browser, and save_entry saves (kind "action"; show_recording shows the clicks that can be saved as their request).\n\n${skill}`;
  }
}

class SetupError extends Error {}
