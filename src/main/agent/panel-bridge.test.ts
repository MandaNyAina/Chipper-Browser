import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeError, parseMessage } from "../../shared/bridge";
import { AgentFiles } from "../stores/agent-files";
import { AgentSettingsStore } from "../stores/agent-settings-store";
import { ApprovalStore } from "../stores/approval-store";
import { type AgentOp, type PanelDeps, panelState, runAgentOp } from "./panel-bridge";

let dir = "";
let deps: PanelDeps;
const coordinator = {
  ready: vi.fn(() => true),
  state: vi.fn(() => ({ conversation: null, running: false, paused: false, approval: null, question: null, error: null, ended: null })),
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
  deps = { coordinator, settings, approvals, files: new AgentFiles(dir), changed: vi.fn(), setPanel: vi.fn(), openSettings: vi.fn(), reveal: vi.fn() };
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

  it("a granted approval is listed and can be revoked", async () => {
    await deps.approvals.add({
      id: "r1", kind: "click", reason: "write", origin: "https://a.example", path: "/x",
      role: "button", name: "Send\u202e", maxAmount: null, createdAt: "2026-01-01",
    });
    const listed = JSON.parse(await run({ op: "settings.get" })) as { rules: { id: string; name: string }[] };
    expect(listed.rules).toEqual([expect.objectContaining({ id: "r1", name: "Send\ufffd" })]);
    expect(JSON.parse(await run({ op: "settings.revoke", id: "r1" }))).toMatchObject({ rules: [] });
  });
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
    await run({ op: "agent.answer", requestId: "r", choice: "no", maxAmount: null });
    expect(coordinator.ask).toHaveBeenCalledWith("hi", null);
    expect(coordinator.answer).toHaveBeenCalledWith("r", "no", null);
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
