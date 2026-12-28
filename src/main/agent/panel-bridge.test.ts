import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeError, parseMessage } from "../../shared/bridge";
import type { Entry } from "../../shared/library";
import { AgentFiles } from "../stores/agent-files";
import { AgentSettingsStore } from "../stores/agent-settings-store";
import { ApprovalStore } from "../stores/approval-store";
import { LibraryStore } from "../stores/library-store";
import { type AgentOp, type PanelDeps, panelState, runAgentOp } from "./panel-bridge";

let dir = "";
let deps: PanelDeps;
let library: LibraryStore;
const coordinator = {
  ready: vi.fn(() => true),
  state: vi.fn(() => ({ conversation: null, running: false, paused: false, bypass: false, approval: null, question: null, error: null, ended: null, replay: null })),
  ask: vi.fn(() => Promise.resolve()),
  answer: vi.fn(() => Promise.resolve()),
  reply: vi.fn(),
  stop: vi.fn(),
  resume: vi.fn(),
  open: vi.fn(() => Promise.resolve()),
  test: vi.fn(() => Promise.resolve(null)),
  deleteConversation: vi.fn(() => Promise.resolve()),
  draft: vi.fn(() => ({ steps: [], params: [], needsUser: false })),
  cleanUp: vi.fn(() => Promise.resolve({ choices: { drop: [], params: [], rows: [], cleared: [] }, name: "n", description: "" })),
  save: vi.fn(() => Promise.resolve()),
  run: vi.fn(() => Promise.resolve({ status: "passed" as const, reads: { page: "private" }, at: "" })),
  analyze: vi.fn(() => Promise.resolve()),
  setBypass: vi.fn(), disconnectExternal: vi.fn(),
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-panel-"));
  const settings = new AgentSettingsStore(dir, {
    isAvailable: () => true,
    encrypt: (text) => Buffer.from(text).reverse(),
    decrypt: (data) => Buffer.from(data).reverse().toString(),
  });
  const approvals = new ApprovalStore(dir);
  await Promise.all([settings.load(), approvals.load()]);
  library = new LibraryStore(dir);
  deps = { coordinator, settings, approvals, files: new AgentFiles(dir), changed: vi.fn(), setPanel: vi.fn(), openSettings: vi.fn(), openLibrary: vi.fn(), library, reveal: vi.fn(), listModels: vi.fn(() => Promise.resolve([{ id: "claude-x", label: "Claude X" }])), mcp: { command: "claude mcp add …", problem: () => null, apply: vi.fn(() => Promise.resolve()) } };
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const run = (message: object): Promise<string> => runAgentOp(parseMessage(JSON.stringify(message)) as AgentOp, deps);
const save = (fields: object) =>
  run({ op: "settings.save", provider: "bedrock", model: "", region: "us-east-1", baseUrl: "", apiKey: "", accessKeyId: "", secretAccessKey: "", ...fields });

const anthropicKey = () =>
  run({ op: "settings.save", provider: "anthropic", model: "", region: "", baseUrl: "", apiKey: "sk-a", accessKeyId: "", secretAccessKey: "" });

describe("settings", () => {
  const models = (fields: object) => run({ op: "settings.models", provider: "anthropic", region: "", baseUrl: "", apiKey: "", accessKeyId: "", secretAccessKey: "", ...fields });

  it("lists the models with the typed key, or the saved one of the same provider", async () => {
    expect(JSON.parse(await models({ apiKey: "sk-typed" }))).toEqual({ models: [{ id: "claude-x", label: "Claude X" }] });
    expect(deps.listModels).toHaveBeenLastCalledWith({ provider: "anthropic", region: null, baseUrl: null }, { apiKey: "sk-typed" });
    await anthropicKey();
    expect(await models({})).not.toContain("sk-a");
    expect(deps.listModels).toHaveBeenLastCalledWith(expect.anything(), { apiKey: "sk-a" });
  });

  it("lets the panel change the model, and keeps the key", async () => {
    await expect(run({ op: "agent.models" })).rejects.toThrow("Set up a provider");
    await anthropicKey();
    expect(await run({ op: "agent.models" })).not.toContain("sk-a");
    await run({ op: "agent.set_model", model: "claude-x" });
    expect(deps.settings.credentials()).toMatchObject({ settings: { provider: "anthropic", model: "claude-x" }, secrets: { apiKey: "sk-a" } });
  });

  it("never sends a saved key to another provider", async () => {
    await anthropicKey();
    await expect(models({ provider: "openai" })).rejects.toThrow("Enter the API key.");
    expect(deps.listModels).not.toHaveBeenCalled();
  });

  it("settings tell what the memory holds, and clear it", async () => {
    await mkdir(join(dir, "memory"), { recursive: true });
    await writeFile(join(dir, "memory", "AGENTS.md"), "one\ntwo\n");
    const shown = await run({ op: "settings.get" });
    expect(JSON.parse(shown)).toMatchObject({ memory: { notes: 2, isUnknown: true } });
    expect(shown).not.toContain("two");
    expect(JSON.parse(await run({ op: "settings.clear_memory" }))).toMatchObject({ memory: { notes: 0, isUnknown: false } });
    expect(await deps.files.memory()).toBe("");
  });

  it("settings.get never contains a secret", async () => {
    const saved = await save({ accessKeyId: "AKIA-very-secret", secretAccessKey: "s3cr3t-value" });
    for (const reply of [saved, await run({ op: "settings.get" })]) {
      expect(reply).not.toContain("AKIA-very-secret");
      expect(reply).not.toContain("s3cr3t-value");
      expect(JSON.parse(reply)).toMatchObject({ hasSecret: true, secretUnreadable: false, settings: { provider: "bedrock" } });
    }
  });

  it("empty key fields keep the saved keys", async () => {
    await save({ accessKeyId: "a", secretAccessKey: "b" });
    await save({ model: "other" });
    expect(deps.settings.credentials()?.secrets).toEqual({ accessKeyId: "a", secretAccessKey: "b" });
  });

  it("one AWS key without the other is refused and changes nothing", async () => {
    await save({ accessKeyId: "a", secretAccessKey: "b" });
    await expect(save({ accessKeyId: "new" })).rejects.toThrow("Enter both AWS keys");
    expect(deps.settings.credentials()?.secrets).toEqual({ accessKeyId: "a", secretAccessKey: "b" });
  });

  const anthropic = (fields: object = {}) =>
    run({ op: "settings.save", provider: "anthropic", model: "", region: "", baseUrl: "", apiKey: "", accessKeyId: "", secretAccessKey: "", ...fields });

  it("a provider without a typed or saved key is refused, and the working key stays", async () => {
    await anthropic({ apiKey: "sk-a" });
    for (const fields of [{ provider: "openai" }, { provider: "openai", accessKeyId: "left-over" }]) {
      await expect(anthropic(fields)).rejects.toThrow("Enter the API key.");
    }
    await expect(save({})).rejects.toThrow("Enter both AWS keys.");
    expect(deps.settings.credentials()).toMatchObject({ settings: { provider: "anthropic" }, secrets: { apiKey: "sk-a" } });
    await anthropic({ model: "other", accessKeyId: "left-over" });
    expect(deps.settings.credentials()?.secrets).toEqual({ apiKey: "sk-a" });
  });

  it("a saved key that cannot be read has to be typed again", async () => {
    await writeFile(join(dir, "secrets.bin"), "garbage");
    await deps.settings.load();
    await expect(anthropic()).rejects.toThrow("Enter the API key.");
    expect(await readFile(join(dir, "secrets.bin"), "utf8")).toBe("garbage");
    expect(JSON.parse(await anthropic({ apiKey: "sk-new" }))).toMatchObject({ hasSecret: true, secretUnreadable: false });
  });

  it("a locked store says why, whatever was typed", async () => {
    await writeFile(join(dir, "settings.json"), "{");
    await deps.settings.load();
    await expect(anthropic()).rejects.toThrow("could not be read");
  });

  it("a provider that needs no key is saved without one", async () => {
    expect(JSON.parse(await anthropic({ provider: "ollama" }))).toMatchObject({ settings: { provider: "ollama" } });
  });

  it("the panel is told after a save", async () => {
    await anthropic({ apiKey: "sk-a" });
    expect(deps.changed).toHaveBeenCalledTimes(1);
  });

  it("the accounts are saved as hosts", async () => {
    expect(JSON.parse(await run({ op: "settings.accounts", hosts: ["https://Mail.Example.com/x", ""] }))).toMatchObject({
      accounts: ["mail.example.com"],
    });
  });

  it("turns the MCP server on and off, and shows how to connect to it", async () => {
    expect(JSON.parse(await run({ op: "settings.get" }))).toMatchObject({ mcp: { enabled: false, command: "claude mcp add …", problem: null } });
    const apply = vi.spyOn(deps.mcp, "apply");
    expect(JSON.parse(await run({ op: "settings.mcp", enabled: true }))).toMatchObject({ mcp: { enabled: true } });
    expect(deps.settings.view().mcp).toBe(true);
    expect(JSON.parse(await run({ op: "settings.mcp_ask", enabled: true }))).toMatchObject({ mcp: { asksInProgram: true } });
    expect(apply).toHaveBeenCalledOnce();
  });

  it("a granted approval is listed and can be revoked", async () => {
    await deps.approvals.add({
      id: "r1", kind: "click", reason: "write", origin: "https://a.example", path: "/x",
      role: "button", name: "Send\u202e", maxAmount: null, createdAt: "2026-01-01", accounts: [], pin: null, covers: "It\u202e", request: null,
    });
    const listed = JSON.parse(await run({ op: "settings.get" })) as { rules: { id: string; name: string }[] };
    expect(listed.rules).toEqual([expect.objectContaining({ id: "r1", name: "Send\ufffd", covers: "It\ufffd", request: null })]);
    expect(JSON.parse(await run({ op: "settings.revoke", id: "r1" }))).toMatchObject({ rules: [] });
  });
});

it("a rule for a request is listed with its method, address, operation and the fields that may change", async () => {
  await deps.approvals.add({
    id: "r2", kind: "request", reason: "write", origin: "https://a.example", path: "", role: "", name: "", maxAmount: null, createdAt: "2026-01-01", accounts: [], pin: null,
    covers: "", request: { method: "POST", address: "https://a.example/api", operation: "mutation A", variable: ["/body/n\u202e", "/body/"], labels: ["n\u202e\n", " "], unseen: [], fingerprint: "a".repeat(64) },
  });
  const listed = JSON.parse(await run({ op: "settings.get" })) as { rules: unknown[] };
  expect(listed.rules).toEqual([expect.objectContaining({ request: { method: "POST", address: "https://a.example/api", operation: "mutation A", labels: ["n\ufffd\ufffd", "(no name)"] } })]);
});

describe("the panel", () => {
  it("tells the state and whether a task can start", async () => {
    expect(JSON.parse(await run({ op: "agent.state" }))).toMatchObject({ ready: true, state: { running: false } });
  });

  it("says that the saved key is not decrypted yet, until it is asked for", async () => {
    await anthropicKey();
    await deps.settings.load();
    expect(panelState(deps)).toMatchObject({ loading: true });
    expect(JSON.parse(await run({ op: "agent.state" }))).toMatchObject({ loading: false });
    await deps.settings.load();
    expect(JSON.parse(await run({ op: "settings.get" }))).toMatchObject({ hasSecret: true });
  });

  it("hands a request and an answer to the coordinator", async () => {
    await run({ op: "agent.ask", text: "hi", conversationId: null });
    await run({ op: "agent.answer", requestId: "r", choice: "no", maxAmount: null, variable: ["/body/a"] });
    expect(coordinator.ask).toHaveBeenCalledWith("hi", null);
    expect(coordinator.answer).toHaveBeenCalledWith("r", "no", null, ["/body/a"]);
  });

  it("saves a task from the choices of the user, never from steps sent by the page", async () => {
    const choices = { drop: [1], params: [], rows: [], cleared: [] };
    const steps = [{ do: "open", url: "https://evil.example/" }];
    expect(JSON.parse(await run({ op: "library.draft", id: "t", choices }))).toEqual({ steps: [], params: [], needsUser: false });
    expect(JSON.parse(await run({ op: "library.cleanup", id: "t", choices }))).toMatchObject({ name: "n" });
    expect(coordinator.cleanUp).toHaveBeenCalledWith("t", choices);
    await run({ op: "library.save", id: "t", choices, name: "A", kind: "test", description: "", steps });
    expect(coordinator.save).toHaveBeenCalledWith("t", choices, { name: "A", kind: "test", description: "" });
  });

  it("deletes through the coordinator", async () => {
    await run({ op: "agent.delete", id: "11111111-2222-3333-4444-555555555555" });
    expect(coordinator.deleteConversation).toHaveBeenCalled();
  });

  it("gives and reveals a report only by the name of a report", async () => {
    const { name, path } = await deps.files.saveReport("Prices", "# Hello");
    expect(JSON.parse(await run({ op: "agent.report", name }))).toEqual({ name, text: "# Hello" });
    await run({ op: "agent.reveal_report", name });
    expect(deps.reveal).toHaveBeenCalledWith(path);
    for (const bad of ["../settings.json", "2000-01-01-none.md"]) {
      await expect(run({ op: "agent.reveal_report", name: bad })).rejects.toThrow(BridgeError);
    }
    expect(deps.reveal).toHaveBeenCalledTimes(1);
  });
});

describe("the library", () => {
  const entry: Entry = {
    version: 1, name: "Sales\u202e", kind: "action", description: "", needsUser: false,
    params: [{ name: "period", default: "30 days" }],
    steps: [{ do: "open", url: "https://shop.example/?p={period}" }, { do: "read", target: null, as: "page" }],
  };

  it("lists the entries without what was read, and the broken files with why", async () => {
    const id = await library.add(entry);
    await library.setLastRun(id, { status: "failed", step: 2, reason: "no\u202e", reads: { page: "private" }, at: "2026-12-23T10:00:00.000Z" });
    const broken = "00000000-0000-4000-8000-000000000000";
    await writeFile(join(dir, "library", `${broken}.json`), "{");
    await writeFile(join(dir, "library", "a\u202eb.json"), "{");
    const reply = await run({ op: "library.list" });
    expect(reply).not.toContain("private");
    const { entries, broken: files } = JSON.parse(reply) as { entries: unknown[]; broken: unknown[] };
    expect(entries).toEqual([{
      id, name: "Sales\ufffd", kind: "action", params: 1, runError: null,
      lastRun: { status: "failed", step: 2, reason: "no\ufffd", at: "2026-12-23T10:00:00.000Z" },
    }]);
    expect(files).toEqual([
      { id: broken, file: `${broken}.json`, error: expect.any(String) as string, canDelete: true },
      { id: "a\u202eb", file: "a\ufffdb.json", error: expect.any(String) as string, canDelete: false },
    ]);
  });

  it("gives one entry, with its steps and what was read", async () => {
    const id = await library.add(entry);
    await library.setLastRun(id, { status: "passed", reads: { page: "a\nb\u202e" }, at: "x" });
    const got = JSON.parse(await run({ op: "library.get", id })) as Record<string, unknown>;
    expect(got).toMatchObject({ id, params: entry.params, needsUser: false, runError: null, lastRun: { status: "passed", reads: [{ name: "page", text: "a\nb\ufffd" }] } });
    expect(got.steps).toEqual([
      { label: "Open", element: null, where: "", values: [{ field: "url", parts: [{ text: "https://shop.example/?p=", isParam: false }, { text: "period", isParam: true }] }] },
      { label: "Read the page as “page”", element: null, where: "", values: [] },
    ]);
    await writeFile(join(dir, "library", "runs", `${id}.json`), "garbage");
    expect(JSON.parse(await run({ op: "library.get", id }))).toMatchObject({ lastRun: null, runError: expect.any(String) as string });
    await expect(run({ op: "library.get", id: "00000000-0000-4000-8000-000000000001" })).rejects.toThrow("no longer exists");
    await expect(run({ op: "library.get", id: "../agent/settings" })).rejects.toThrow("not a library id");
  });

  it("runs in the panel, and gives back no text of a page", async () => {
    const reply = await run({ op: "library.run", id: "x", values: { period: "a" } });
    expect(deps.setPanel).toHaveBeenCalledWith(true);
    expect(coordinator.run).toHaveBeenCalledWith("x", { period: "a" });
    expect(JSON.parse(reply)).toEqual({ status: "passed" });
  });

  it("deletes one entry and gives what is left; a file that is no entry stays", async () => {
    const id = await library.add(entry);
    await writeFile(join(dir, "library", "mine.json"), "{");
    await expect(run({ op: "library.delete", id: "mine" })).rejects.toThrow("not a library id");
    expect(JSON.parse(await run({ op: "library.delete", id }))).toMatchObject({ entries: [], broken: [{ id: "mine" }] });
  });

  it("is opened from the panel, and an analysis names only a run", async () => {
    await run({ op: "library.open" });
    expect(deps.openLibrary).toHaveBeenCalled();
    await run({ op: "library.analyze", runId: "r", reads: { page: "forged" } });
    expect(coordinator.analyze).toHaveBeenCalledWith("r");
  });
});

describe("library.export", () => {
  const shop: Entry = {
    version: 1,
    name: "Add to the cart",
    kind: "test",
    description: "",
    params: [],
    needsUser: false,
    steps: [{ do: "open", url: "http://localhost:4173/shop.html" }, { do: "expect", text: "Shop" }],
  };

  it("writes the test beside the library, private, and never over another", async () => {
    const id = await library.add(shop);
    const first = JSON.parse(await run({ op: "library.export", id })) as { path: string; variables: string[] };
    const second = JSON.parse(await run({ op: "library.export", id })) as { path: string };
    expect(first.path).toBe(join(dir, "library", "exports", "add-to-the-cart.spec.ts"));
    expect(second.path).toBe(join(dir, "library", "exports", "add-to-the-cart-2.spec.ts"));
    expect(await readFile(first.path, "utf8")).toContain('test("Add to the cart"');
    expect((await stat(first.path)).mode & 0o777).toBe(0o600);
    await run({ op: "library.reveal_export", name: "add-to-the-cart.spec.ts" });
    expect(deps.reveal).toHaveBeenCalledWith(first.path);
    await expect(run({ op: "library.reveal_export", name: "../../secret.spec.ts" })).rejects.toThrow("not an exported test");
  });

  it("writes nothing for an action, and says why", async () => {
    const id = await library.add({ ...shop, kind: "action" });
    await expect(run({ op: "library.export", id })).rejects.toThrow("Only a test");
    await expect(readdir(join(dir, "library", "exports"))).rejects.toThrow("ENOENT");
  });
});
