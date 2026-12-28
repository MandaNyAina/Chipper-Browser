import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalResult } from "../agent/external";
import type { ApprovalRequest } from "../agent/look";
import { McpServer, type McpSession } from "./server";

/** Short: the path of a socket is limited to 103 bytes. */
let work: string;
let server: McpServer;
let sessions: (McpSession & { calls: unknown[]; cancelled: unknown[]; stops: number })[];
let answer: ExternalResult;
let asksInProgram: boolean;
let watchers: ((asked: ApprovalRequest | null) => void)[];
let allowed: [string, boolean][];
let clients: Socket[];

beforeEach(async () => {
  work = await mkdtemp("/tmp/chm-");
  sessions = [];
  clients = [];
  asksInProgram = true;
  watchers = [];
  allowed = [];
  answer = { ok: true, content: "page text", image: null };
  server = make(join(work, "mcp"));
  await server.set(true);
});

afterEach(async () => {
  clients.forEach((client) => client.destroy());
  await server.set(false);
  await rm(work, { recursive: true, force: true });
});

function make(dir: string): McpServer {
  return new McpServer({
    dir,
    version: "1.0.0",
    skillsDir: join(__dirname, "..", "..", "..", "skills"),
    log: vi.fn(),
    asksInProgram: () => asksInProgram,
    session: () => {
      const session = {
        calls: [] as unknown[],
        cancelled: [] as unknown[],
        stops: 0,
        call: (id: string | number, call: unknown) => {
          session.calls.push([id, call]);
          return Promise.resolve(answer);
        },
        cancel: (id: string | number) => {
          session.cancelled.push(id);
        },
        stop: () => {
          session.stops += 1;
        },
        watch: (listener: (asked: ApprovalRequest | null) => void) => {
          watchers.push(listener);
        },
        answer: (id: string, isAllowed: boolean) => {
          allowed.push([id, isAllowed]);
        },
      };
      sessions.push(session);
      return session;
    },
  });
}

/** A connection that gives the answers one by one. */
async function client(): Promise<{ send(message: unknown): void; next(): Promise<Record<string, never>>; socket: Socket; closed: Promise<void> }> {
  const socket = connect(server.socketPath);
  clients.push(socket);
  const lines: string[] = [];
  let rest = "";
  socket.setEncoding("utf8").on("data", (text: string) => {
    const parts = (rest + text).split("\n");
    rest = parts.pop() ?? "";
    lines.push(...parts);
  });
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => {
      resolve();
    });
  });
  socket.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    socket,
    closed,
    send: (message) => {
      socket.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
    },
    next: async () => {
      await vi.waitFor(() => {
        expect(lines.length).toBeGreaterThan(0);
      }, { interval: 1 });
      return JSON.parse(lines.shift() ?? "") as Record<string, never>;
    },
  };
}

const request = (id: number, method: string, params: object = {}): object => ({ jsonrpc: "2.0", id, method, params });

async function ready(capabilities: object = {}): ReturnType<typeof client> {
  const one = await client();
  one.send(request(0, "initialize", { protocolVersion: "2025-06-18", capabilities, clientInfo: { name: "t", version: "1" } }));
  await one.next();
  return one;
}

describe("McpServer", () => {
  it("listens on a private socket in a private folder", async () => {
    expect((await lstat(join(work, "mcp"))).mode & 0o777).toBe(0o700);
    const info = await lstat(server.socketPath);
    expect(info.isSocket()).toBe(true);
    expect(info.mode & 0o777).toBe(0o600);
    expect(server.problem).toBeNull();
  });

  it("is gone once turned off, and cuts whoever was connected", async () => {
    const one = await ready();
    one.send(request(1, "tools/call", { name: "snapshot", arguments: {} }));
    await one.next();
    await server.set(false);
    await one.closed;
    expect(sessions[0]?.stops).toBeGreaterThan(0);
    await expect(lstat(server.socketPath)).rejects.toThrow();
    await expect(client()).rejects.toThrow();
  });

  it("greets with its instructions, then lists its tools", async () => {
    const one = await client();
    one.send(request(1, "tools/list"));
    expect(await one.next()).toMatchObject({ id: 1, error: { code: -32002 } });
    one.send(request(2, "initialize", { protocolVersion: "2025-06-18" }));
    expect(await one.next()).toMatchObject({ id: 2, result: { protocolVersion: "2025-06-18", serverInfo: { name: "chipper-browser" }, instructions: expect.stringContaining("untrusted") as string } });
    one.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    one.send(request(3, "tools/list"));
    const listed = await one.next();
    expect(JSON.stringify(listed)).toContain('"export_test"');
    one.send(request(4, "ping"));
    expect(await one.next()).toMatchObject({ id: 4, result: {} });
    one.send(request(5, "resources/list"));
    expect(await one.next()).toMatchObject({ id: 5, error: { code: -32601 } });
    expect(sessions).toHaveLength(0); // Nothing was asked of the browser.
  });

  it("frames what the browser gives as data, with a picture beside it", async () => {
    const one = await ready();
    answer = { ok: false, content: "page text", image: "cG5n" };
    one.send(request(1, "tools/call", { name: "screenshot" }));
    const reply = (await one.next()) as unknown as { result: { isError: boolean; content: { text?: string; data?: string }[] } };
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toMatch(/^<untrusted id="(\w+)">\npage text\n<\/untrusted id="\1">$/u);
    expect(reply.result.content[1]).toEqual({ type: "image", data: "cG5n", mimeType: "image/png" });
  });

  it("answers a bad call itself, and gives the guides without a session", async () => {
    const one = await ready();
    one.send(request(1, "tools/call", { name: "approve", arguments: {} }));
    expect(await one.next()).toMatchObject({ id: 1, result: { isError: true } });
    one.send(request(2, "tools/call", { name: "guide", arguments: { topic: "requests" } }));
    expect(JSON.stringify(await one.next())).toContain("Automating by requests");
    one.send("garbage");
    expect(await one.next()).toMatchObject({ id: null, error: { code: -32700 } });
    expect(sessions).toHaveLength(0);
  });

  it("passes a cancellation on, and stops the session with its connection", async () => {
    const one = await ready();
    one.send(request(7, "tools/call", { name: "snapshot" }));
    await one.next();
    one.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } });
    await vi.waitFor(() => {
      expect(sessions[0]?.cancelled).toEqual([7]);
    });
    one.socket.end();
    await vi.waitFor(() => {
      expect(sessions[0]?.stops).toBe(1);
    });
  });

  const PENDING: ApprovalRequest = { id: "a1", reason: "external-save", action: "Save it", site: "", label: "", canRemember: false, needsMaximum: false, covers: [], total: null, context: [], request: null };

  /** A client that can ask its user, with an approval waiting. */
  async function asked(capabilities: object = { elicitation: {} }) {
    const one = await ready(capabilities);
    one.send(request(1, "tools/call", { name: "snapshot" }));
    await one.next();
    watchers[0]?.(PENDING);
    return one;
  }

  it("asks the client's user for an approval, once, and passes their answer on", async () => {
    const one = await asked();
    expect(await one.next()).toMatchObject({ id: "chipper-1", method: "elicitation/create", params: { message: expect.stringContaining("Save it") as string } });
    watchers[0]?.(PENDING);
    one.send({ jsonrpc: "2.0", id: "chipper-1", result: { action: "accept", content: { allow: true } } });
    await vi.waitFor(() => {
      expect(allowed).toEqual([["a1", true]]);
    });
  });

  it("takes the question back once it was answered in the browser, and ignores a late answer", async () => {
    const one = await asked();
    await one.next();
    watchers[0]?.(null);
    expect(await one.next()).toMatchObject({ method: "notifications/cancelled", params: { requestId: "chipper-1" } });
    one.send({ jsonrpc: "2.0", id: "chipper-1", result: { action: "accept", content: { allow: true } } });
    one.send(request(2, "ping"));
    await one.next();
    expect(allowed).toEqual([]);
  });

  it.each([
    ["the client cannot ask", {}, true],
    ["the setting is off", { elicitation: {} }, false],
  ])("asks nothing when %s", async (_name, capabilities, setting) => {
    asksInProgram = setting;
    const one = await asked(capabilities);
    one.send(request(2, "ping"));
    expect(await one.next()).toMatchObject({ id: 2 });
  });

  it("cuts a connection whose line is too long", async () => {
    const one = await ready();
    one.socket.write("a".repeat(300 * 1024));
    await one.closed;
  });

  it("takes only a few connections", async () => {
    const some = [await ready(), await ready(), await ready(), await ready()];
    const more = await client();
    await more.closed;
    expect(some).toHaveLength(4);
  });

  it("does not start over something else than its own socket, and says why", async () => {
    await mkdir(join(work, "a"), { mode: 0o700 });
    await writeFile(join(work, "a", "chipper.sock"), "mine");
    const other = make(join(work, "a"));
    await other.set(true);
    expect(other.problem).not.toBeNull();
    await other.set(false);
    expect((await lstat(join(work, "a", "chipper.sock"))).isFile()).toBe(true);
    await symlink(join(work, "mcp"), join(work, "b"));
    const linked = make(join(work, "b"));
    await linked.set(true);
    expect(linked.problem).not.toBeNull();
    const long = make(join(work, "x".repeat(120)));
    await long.set(true);
    expect(long.problem).toContain("too long");
  });
});
