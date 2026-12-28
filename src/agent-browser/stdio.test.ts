import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { McpOffer, McpSession } from "../main/mcp/connection";
import { parsePreviewCall } from "../shared/preview-mcp";
import { Stdio } from "./stdio";

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function setUp(call: McpSession["call"] = () => Promise.resolve({ ok: true, content: "done", image: null })) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const [ended, failed] = [vi.fn(), vi.fn()];
  const stdio = new Stdio({ input, output, ended, failed });
  const session = { call: vi.fn(call), cancel: vi.fn(), stop: vi.fn(), watch: vi.fn(), answer: vi.fn() };
  const offer: McpOffer = { name: "n", version: "1", instructions: "i", tools: () => [], parse: parsePreviewCall, guide: () => "g", session: () => session, asksInProgram: () => false, isSingle: true };
  const send = (...messages: object[]): void => {
    input.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
  };
  const answers = (): { id: number; result?: { content: { text: string }[] }; error?: object }[] =>
    String((output.read() as Buffer | null) ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line) as never);
  return { input, stdio, ended, failed, session, offer, send, answers };
}

const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
const look = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "snapshot", arguments: {} } };

describe("Stdio", () => {
  it("takes the accounts of the first line, and keeps what follows until it is opened", async () => {
    const { stdio, offer, send, answers } = setUp();
    send({ accounts: { a: "secret" } }, hello);
    expect(await stdio.accounts).toEqual(new Map([["a", "secret"]]));
    expect(answers()).toEqual([]);
    stdio.open(offer);
    await settle();
    expect(answers()).toMatchObject([{ id: 1 }]);
  });

  it("works without accounts: the first line is then a message", async () => {
    const { stdio, offer, send, answers } = setUp();
    send(hello);
    expect((await stdio.accounts).size).toBe(0);
    stdio.open(offer);
    await settle();
    expect(answers()).toMatchObject([{ id: 1 }]);
  });

  it("stops on a first line it cannot read, and does nothing of what follows", async () => {
    const { stdio, offer, input, send, answers, failed } = setUp();
    input.write("oops\n");
    send(hello);
    await settle();
    expect(failed).toHaveBeenCalledOnce();
    stdio.open(offer);
    await settle();
    expect(answers()).toEqual([]);
  });

  it("is one session: a second initialize is refused", async () => {
    const { stdio, offer, send, answers } = setUp();
    stdio.open(offer);
    send(hello, { ...hello, id: 2 });
    await settle();
    expect(answers()).toMatchObject([{ id: 1, result: {} }, { id: 2, error: {} }]);
  });

  it("tells once its input ends", async () => {
    const { input, ended } = setUp();
    input.end();
    await settle();
    expect(ended).toHaveBeenCalledOnce();
  });

  it("answers the call under way with why it stops, once, and takes no other", async () => {
    let finish: (result: { ok: boolean; content: string; image: null }) => void = () => undefined;
    const { stdio, offer, send, answers, session } = setUp(() => new Promise((resolve) => (finish = resolve)));
    stdio.open(offer);
    send(hello, look);
    await settle();
    answers();
    stdio.close("The user stopped.");
    finish({ ok: true, content: "late", image: null });
    send({ ...look, id: 3 });
    await stdio.flushed();
    await settle();
    expect(answers()).toMatchObject([{ id: 2, result: { content: [{ text: "The user stopped." }], isError: true } }]);
    expect(session.call).toHaveBeenCalledOnce();
  });
});
