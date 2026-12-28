import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, parseProviderSettings } from "../../shared/agent-config";
import { AgentSettingsStore, type Cipher } from "./agent-settings-store";

const anthropic = parseProviderSettings({ provider: "anthropic" });
const openai = parseProviderSettings({ provider: "openai" });
const ollama = parseProviderSettings({ provider: "ollama" });
const KEY = "sk-test-very-secret-123";

/** Reversible, but the clear text never appears in the output. */
const cipher: Cipher = {
  isAvailable: () => true,
  encrypt: (text) => Buffer.from(Buffer.from(text).map((byte) => byte ^ 0x5a)),
  decrypt: (data) => Buffer.from(data.map((byte) => byte ^ 0x5a)).toString(),
};
const unavailable: Cipher = {
  isAvailable: () => false,
  encrypt: () => {
    throw new Error("no keychain");
  },
  decrypt: () => {
    throw new Error("no keychain");
  },
};

let root: string;
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chipper-agent-"));
  dir = join(root, "agent");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function open(using: Cipher = cipher): Promise<AgentSettingsStore> {
  const store = new AgentSettingsStore(dir, using);
  await store.load();
  await store.unlock();
  return store;
}

async function seed(name: string, content: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), content);
}

async function everyByte(): Promise<string> {
  const names = await readdir(dir);
  const contents = await Promise.all(names.map((name) => readFile(join(dir, name), "latin1")));
  return contents.join("\n");
}

describe("AgentSettingsStore", () => {
  it("is empty on a new profile", async () => {
    const store = await open();
    expect(store.view()).toEqual({ settings: null, hasSecret: false, secretUnreadable: false, accounts: [], lockedReason: null, mcp: false, mcpAsk: false });
    expect(store.credentials()).toBeNull();
  });

  it("keeps the MCP setting, off unless turned on, without the key", async () => {
    const store = new AgentSettingsStore(dir, unavailable);
    await store.load();
    expect(store.view().mcp).toBe(false);
    await store.setMcp(true);
    expect((await open()).view().mcp).toBe(true);
    await store.setMcp(false);
    expect(await readFile(join(dir, "settings.json"), "utf8")).not.toContain("mcp");
  });

  it("locks on an MCP setting it cannot understand, and then keeps it off", async () => {
    await seed("settings.json", '{"provider":null,"accounts":[],"mcp":"yes"}');
    const store = await open();
    expect(store.view()).toMatchObject({ mcp: false, lockedReason: expect.any(String) as string });
    await expect(store.setMcp(true)).rejects.toThrow(ConfigError);
  });

  it("what one store saves, the next one reads, in private files", async () => {
    const first = await open();
    await first.saveProvider(anthropic, { apiKey: ` ${KEY} ` });
    await first.setAccounts(["https://Admin.Shopify.com/x", "admin.shopify.com", "  "]);
    const second = await open();
    expect(second.credentials()).toEqual({ settings: anthropic, secrets: { apiKey: KEY } });
    expect(second.view().accounts).toEqual(["admin.shopify.com"]);
    for (const name of ["settings.json", "secrets.bin"]) {
      expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600);
    }
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it("secrets are never written in clear", async () => {
    const store = await open();
    const bedrock = parseProviderSettings({ provider: "bedrock", region: "eu-west-3" });
    await store.saveProvider(bedrock, { accessKeyId: "AKIA_CLEAR_ID", secretAccessKey: KEY });
    const bytes = await everyByte();
    expect(bytes).not.toContain(KEY);
    expect(bytes).not.toContain("AKIA_CLEAR_ID");
  });

  it("saving is refused when encryption is unavailable", async () => {
    const store = await open(unavailable);
    await expect(store.saveProvider(anthropic, { apiKey: KEY })).rejects.toThrow(ConfigError);
    expect(store.view().settings).toBeNull();
    await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
    // Nothing to encrypt: a provider without a secret can still be saved.
    await store.saveProvider(ollama, null);
    expect(store.credentials()).toEqual({ settings: ollama, secrets: {} });
  });

  it("the view has no secret field", async () => {
    const store = await open();
    await store.saveProvider(anthropic, { apiKey: KEY });
    expect(Object.keys(store.view()).sort()).toEqual(["accounts", "hasSecret", "lockedReason", "mcp", "mcpAsk", "secretUnreadable", "settings"]);
    expect(store.view().hasSecret).toBe(true);
    expect(JSON.stringify(store.view())).not.toContain(KEY);
  });

  it("null keeps the secret of the same provider", async () => {
    const store = await open();
    await store.saveProvider(anthropic, { apiKey: KEY });
    await store.saveProvider({ ...anthropic, model: "other" }, null);
    expect(store.credentials()?.secrets).toEqual({ apiKey: KEY });
    expect((await open()).credentials()?.settings.model).toBe("other");
  });

  it("changing provider drops the previous secret", async () => {
    const store = await open();
    await store.saveProvider(anthropic, { apiKey: KEY });
    await store.saveProvider(openai, null);
    expect(store.view().hasSecret).toBe(false);
    expect(store.credentials()).toBeNull();
    expect(await readdir(dir)).toEqual(["settings.json"]);
    await store.saveProvider(anthropic, null);
    expect((await open()).view().hasSecret).toBe(false);
  });

  it("a secret written for another provider is not handed over", async () => {
    const store = await open();
    await store.saveProvider(anthropic, { apiKey: KEY });
    await seed("settings.json", JSON.stringify({ provider: openai, accounts: [] }));
    const next = await open();
    expect(next.view().hasSecret).toBe(false);
    expect(next.credentials()).toBeNull();
  });

  it("an unreadable settings file is kept and edits are refused", async () => {
    const broken = [
      "not json",
      "[]",
      '{"provider":{"provider":"replicate"},"accounts":[]}',
      '{"provider":null,"accounts":[5]}',
      "x".repeat(70_000),
    ];
    for (const content of broken) {
      await seed("settings.json", content);
      const store = await open();
      expect(store.view().lockedReason).not.toBeNull();
      expect(store.credentials()).toBeNull();
      await expect(store.saveProvider(anthropic, { apiKey: KEY })).rejects.toThrow(ConfigError);
      await expect(store.setAccounts(["a.com"])).rejects.toThrow(ConfigError);
      expect(await readFile(join(dir, "settings.json"), "utf8")).toBe(content);
      expect(await readdir(dir)).toEqual(["settings.json"]);
    }
  });

  it("an unreadable secrets file locks the store", async () => {
    await mkdir(join(dir, "secrets.bin"), { recursive: true });
    const store = await open();
    expect(store.view().lockedReason).not.toBeNull();
    await expect(store.saveProvider(ollama, null)).rejects.toThrow(ConfigError);
  });

  it("a secret that cannot be decrypted is backed up, never overwritten", async () => {
    const first = await open();
    await first.saveProvider(anthropic, { apiKey: KEY });
    const before = await readFile(join(dir, "secrets.bin"));
    const store = await open({
      ...cipher,
      decrypt: () => {
        throw new Error("wrong keychain entry");
      },
    });
    expect(store.view()).toMatchObject({ hasSecret: false, lockedReason: null });
    await store.saveProvider(anthropic, null);
    expect(await readFile(join(dir, "secrets.bin"))).toEqual(before);
    await store.saveProvider(anthropic, { apiKey: "new-key" });
    expect(await readFile(join(dir, "secrets.bin.bak"))).toEqual(before);
    expect((await open()).credentials()?.secrets).toEqual({ apiKey: "new-key" });
  });

  it("reading the files at startup never touches the keychain, the first need does, once", async () => {
    await (await open()).saveProvider(anthropic, { apiKey: KEY });
    const isAvailable = vi.fn(() => true);
    const decrypt = vi.fn((data: Buffer) => cipher.decrypt(data));
    const store = new AgentSettingsStore(dir, { ...cipher, isAvailable, decrypt });
    await store.load();
    expect(isAvailable).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(store.keyPending).toBe(true);
    expect(store.credentials()).toBeNull();
    expect(store.view()).toMatchObject({ settings: anthropic, hasSecret: false, lockedReason: null });
    await Promise.all([store.unlock(), store.unlock()]);
    await store.unlock();
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(store.keyPending).toBe(false);
    expect(store.credentials()?.secrets).toEqual({ apiKey: KEY });
  });

  it("nothing is pending without a saved key", async () => {
    const store = new AgentSettingsStore(dir, cipher);
    await store.load();
    expect(store.keyPending).toBe(false);
    await store.saveProvider(ollama, null);
    await store.load();
    expect(store.keyPending).toBe(false);
    expect(store.credentials()).toEqual({ settings: ollama, secrets: {} });
  });

  it("an edit made before the key was decrypted does not lose it", async () => {
    await (await open()).saveProvider(anthropic, { apiKey: KEY });
    const store = new AgentSettingsStore(dir, cipher);
    await store.load();
    await store.saveProvider({ ...anthropic, model: "other" }, null);
    expect((await open()).credentials()).toMatchObject({ settings: { model: "other" }, secrets: { apiKey: KEY } });
  });

  it("edits are refused before the files were read", async () => {
    const store = new AgentSettingsStore(dir, cipher);
    await expect(store.saveProvider(ollama, null)).rejects.toThrow(ConfigError);
    expect(store.credentials()).toBeNull();
  });

  it("a failed write changes nothing", async () => {
    const store = await open();
    await store.saveProvider(anthropic, { apiKey: KEY });
    const before = await readFile(join(dir, "secrets.bin"));
    // A directory in the way of settings.json makes the final rename fail.
    await rm(join(dir, "settings.json"));
    await mkdir(join(dir, "settings.json"));
    await expect(store.saveProvider(openai, { apiKey: "other" })).rejects.toThrow(ConfigError);
    expect(store.credentials()).toEqual({ settings: anthropic, secrets: { apiKey: KEY } });
    expect(await readFile(join(dir, "secrets.bin"))).toEqual(before);
  });

  it("an oversize input is refused and the next start is not locked", async () => {
    const store = await open();
    await expect(store.setAccounts([`${"a".repeat(70_000)}.com`])).rejects.toThrow(ConfigError);
    const baseUrl = `http://a.test/${"é".repeat(1000)}`;
    await expect(store.saveProvider({ ...ollama, baseUrl }, null)).rejects.toThrow(ConfigError);
    expect((await open()).view().lockedReason).toBeNull();
  });

  it("refuses control characters in a secret, but trims a pasted newline", async () => {
    const store = await open();
    for (const apiKey of ["sk-a\nsk-b", "sk\u0000x", "sk\tx"]) {
      await expect(store.saveProvider(anthropic, { apiKey })).rejects.toThrow(ConfigError);
    }
    expect(store.view().settings).toBeNull();
    await store.saveProvider(anthropic, { apiKey: `${KEY}\n` });
    expect(store.credentials()?.secrets).toEqual({ apiKey: KEY });
  });

  it("a failed secrets write leaves an undecryptable file where it was", async () => {
    await (await open()).saveProvider(anthropic, { apiKey: KEY });
    const file = join(dir, "secrets.bin");
    const before = await readFile(file);
    const store = await open({
      ...cipher,
      decrypt: () => {
        throw new Error("wrong keychain entry");
      },
    });
    // A file already sitting at the temporary name makes the atomic write fail.
    const now = vi.spyOn(Date, "now").mockReturnValue(1);
    await writeFile(`${file}.${String(process.pid)}.1.tmp`, "");
    try {
      await expect(store.saveProvider(anthropic, { apiKey: "new-key" })).rejects.toThrow(ConfigError);
    } finally {
      now.mockRestore();
    }
    expect(await readFile(file)).toEqual(before);
  });

  it("refuses bad settings, oversized secrets and bad accounts", async () => {
    const store = await open();
    await expect(store.saveProvider({ ...ollama, baseUrl: "file:///x" }, null)).rejects.toThrow(ConfigError);
    await expect(store.saveProvider(anthropic, { apiKey: "k".repeat(5000) })).rejects.toThrow(ConfigError);
    await expect(store.setAccounts(["a.com", "not a host"])).rejects.toThrow(ConfigError);
    const many = Array.from({ length: 201 }, (_, index) => `a${String(index)}.com`);
    await expect(store.setAccounts(many)).rejects.toThrow(ConfigError);
    expect(store.view()).toMatchObject({ settings: null, accounts: [] });
  });
});
