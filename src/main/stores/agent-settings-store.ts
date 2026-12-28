/**
 * The agent's provider settings and account list (`settings.json`) and the provider's secrets
 * (`secrets.bin`, encrypted), in `<profile>/agent`.
 *
 * Same failure policy as the bookmark store (fail closed): when a file cannot be read, or the
 * settings cannot be understood, the store is *locked*: it hands out nothing and refuses every
 * edit, so the file is kept as it is. A secrets file that reads but cannot be decrypted (the
 * keychain entry changed) does not lock, or the key could never be entered again; it is backed up
 * before anything replaces it.
 *
 * The encrypted secrets name their provider, so they are never handed to another one.
 *
 * `load` only reads the files. Decrypting may make macOS ask the user for the keychain, so it waits
 * for the first need ({@link AgentSettingsStore.unlock}), when there is a window to explain it.
 */

import { unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  ConfigError,
  isProviderReady,
  normalizeAccount,
  parseProviderSettings,
  type ProviderId,
  type ProviderSecrets,
  type ProviderSettings,
} from "../../shared/agent-config";
import { copyBackUp, readCapped, readCappedBuffer, writeAtomic, serialQueue } from "../fs-util";

const MAX_FILE_BYTES = 64 * 1024;
const MAX_ACCOUNTS = 200;
const MAX_SECRET_CHARS = 4096;
const SECRET_NAMES = ["apiKey", "accessKeyId", "secretAccessKey"] as const;

/** Electron's `safeStorage`, behind an interface so the store runs without Electron. */
export interface Cipher {
  isAvailable(): boolean | Promise<boolean>;
  encrypt(text: string): Buffer | Promise<Buffer>;
  decrypt(data: Buffer): string | Promise<string>;
}

/** What the settings page may see: no secret. */
export interface AgentSettingsView {
  readonly settings: ProviderSettings | null;
  readonly hasSecret: boolean;
  /** A saved key is there but cannot be decrypted: it has to be typed again. */
  readonly secretUnreadable: boolean;
  readonly accounts: readonly string[];
  readonly lockedReason: string | null;
  /** A program of this computer may drive the browser over MCP. Off unless the user turned it on. */
  readonly mcp: boolean;
  /** Approvals of a connected program are also asked in that program. */
  readonly mcpAsk: boolean;
}

interface StoredSettings {
  readonly settings: ProviderSettings | null;
  readonly accounts: readonly string[];
  readonly mcp: boolean;
  /** Approvals of a connected program are also asked in that program. */
  readonly mcpAsk: boolean;
}

interface StoredSecrets {
  readonly provider: ProviderId;
  readonly secrets: ProviderSecrets;
}

const EMPTY: StoredSettings = { settings: null, accounts: [], mcp: false, mcpAsk: false };
const LOCKED_MESSAGE = "The agent settings could not be read, so they are left untouched.";
const SAVE_MESSAGE = "The settings could not be saved, so nothing was changed.";

/** The known, non-blank secrets of `raw`, trimmed. */
function cleanSecrets(raw: unknown): ProviderSecrets {
  const source = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const clean: Record<string, string> = {};
  for (const name of SECRET_NAMES) {
    const value = source[name];
    const text = typeof value === "string" ? value.trim() : "";
    if (text.length > MAX_SECRET_CHARS) {
      throw new ConfigError("A key is too long.");
    }
    if (/\p{Cc}/u.test(text)) {
      throw new ConfigError("A key holds a line break or another invisible character.");
    }
    if (text !== "") {
      clean[name] = text;
    }
  }
  return clean;
}

function parseSettingsFile(text: string): StoredSettings {
  const data: unknown = JSON.parse(text);
  const { provider, accounts, mcp = false, mcpAsk = false } = (data ?? {}) as Record<string, unknown>;
  if (!Array.isArray(accounts) || typeof mcp !== "boolean" || typeof mcpAsk !== "boolean") {
    throw new ConfigError(LOCKED_MESSAGE);
  }
  const hosts = (accounts as readonly unknown[]).map((entry) => {
    const host = typeof entry === "string" ? normalizeAccount(entry) : null;
    if (host === null) {
      throw new ConfigError(LOCKED_MESSAGE);
    }
    return host;
  });
  return { settings: provider === null ? null : parseProviderSettings(provider), accounts: hosts, mcp, mcpAsk };
}

/** The file-backed agent settings. Create it, `await load()`, then `await unlock()` before the key matters. */
export class AgentSettingsStore {
  private stored: StoredSettings = EMPTY;
  private secret: StoredSecrets | null = null;
  /** What `secrets.bin` held at the load, until it is decrypted. */
  private sealed: Buffer | null = null;
  private unlocking: Promise<void> | null = null;
  /** `secrets.bin` holds something that could not be decrypted: back it up before replacing it. */
  private undecryptable = false;
  private locked: string | null = "The agent settings are not loaded yet.";
  private readonly queue = serialQueue();
  private readonly settingsFile: string;
  private readonly secretsFile: string;

  constructor(
    dir: string,
    private readonly cipher: Cipher,
  ) {
    this.settingsFile = join(dir, "settings.json");
    this.secretsFile = join(dir, "secrets.bin");
  }

  /** Reads both files. Missing files are an empty store. Never writes, never decrypts. */
  async load(): Promise<void> {
    this.stored = EMPTY;
    this.secret = null;
    this.sealed = null;
    this.unlocking = null;
    this.undecryptable = false;
    try {
      const text = await readCapped(this.settingsFile, MAX_FILE_BYTES);
      const data = await readCappedBuffer(this.secretsFile, MAX_FILE_BYTES);
      this.stored = text === null ? EMPTY : parseSettingsFile(text);
      this.sealed = data;
      this.locked = null;
    } catch {
      this.stored = EMPTY;
      this.locked = LOCKED_MESSAGE;
    }
  }

  /** A saved key is not decrypted yet: until then there is none, for {@link view} as for {@link credentials}. */
  get keyPending(): boolean {
    return this.sealed !== null;
  }

  /** Decrypts the saved key, once. May wait for the user's answer to macOS. Never rejects. */
  unlock(): Promise<void> {
    this.unlocking ??= this.open();
    return this.unlocking;
  }

  view(): AgentSettingsView {
    return {
      settings: this.stored.settings,
      hasSecret: Object.keys(this.currentSecrets()).length > 0,
      secretUnreadable: this.undecryptable,
      accounts: this.stored.accounts,
      lockedReason: this.locked,
      mcp: this.stored.mcp,
      mcpAsk: this.stored.mcpAsk,
    };
  }

  /** The provider and its secrets, for the agent process only; `null` when it cannot run. */
  credentials(): { settings: ProviderSettings; secrets: ProviderSecrets } | null {
    const { settings } = this.stored;
    const secrets = this.currentSecrets();
    return settings !== null && isProviderReady(settings, secrets) ? { settings, secrets } : null;
  }

  /**
   * Saves the provider. `secrets` replaces the stored ones; `null` keeps them, which only means
   * something while the provider stays the same: another provider's secrets are dropped.
   */
  saveProvider(settings: ProviderSettings, secrets: ProviderSecrets | null): Promise<void> {
    return this.edit(async () => {
      const checked = parseProviderSettings(settings);
      const { provider } = checked;
      const next: StoredSettings = { ...this.stored, settings: checked };
      let secret = this.secret?.provider === provider ? this.secret : null;
      if (secrets !== null) {
        const clean = cleanSecrets(secrets);
        secret = Object.keys(clean).length > 0 ? { provider, secrets: clean } : null;
      }
      await this.commit(next, secret, secrets !== null);
    });
  }

  /** Replaces the account list. Blank entries are skipped; one unusable entry refuses all. */
  setAccounts(inputs: readonly string[]): Promise<void> {
    return this.edit(async () => {
      const hosts = new Set<string>();
      for (const input of inputs) {
        if (input.trim() === "") {
          continue;
        }
        const host = normalizeAccount(input);
        if (host === null) {
          // The input is not quoted: a key pasted in the wrong field must not end up in a message.
          throw new ConfigError("One of the accounts is not a website address.");
        }
        hosts.add(host);
      }
      if (hosts.size > MAX_ACCOUNTS) {
        throw new ConfigError("There are too many accounts.");
      }
      const next = { ...this.stored, accounts: [...hosts] };
      await this.write(() => this.writeSettings(next));
      this.stored = next;
    });
  }

  /** Turns the MCP server on or off. Leaves the saved key alone, and needs none. */
  setMcp(enabled: boolean): Promise<void> {
    // Not through `edit`: that decrypts the key, which may ask the user for the keychain.
    return this.queue(async () => {
      if (this.locked !== null) {
        throw new ConfigError(this.locked);
      }
      const next = { ...this.stored, mcp: enabled };
      await this.write(() => this.writeSettings(next));
      this.stored = next;
    });
  }

  setMcpAsk(enabled: boolean): Promise<void> {
    return this.queue(async () => {
      if (this.locked !== null) {
        throw new ConfigError(this.locked);
      }
      const next = { ...this.stored, mcpAsk: enabled };
      await this.write(() => this.writeSettings(next));
      this.stored = next;
    });
  }

  private async open(): Promise<void> {
    const { sealed } = this;
    if (sealed === null) {
      return;
    }
    const secret = await this.decrypt(sealed);
    if (this.sealed === sealed) {
      this.secret = secret;
      this.undecryptable = secret === null;
      this.sealed = null;
    }
  }

  private currentSecrets(): ProviderSecrets {
    return this.secret !== null && this.secret.provider === this.stored.settings?.provider ? this.secret.secrets : {};
  }

  private async decrypt(data: Buffer): Promise<StoredSecrets | null> {
    try {
      if (!(await this.cipher.isAvailable())) {
        return null;
      }
      const raw = JSON.parse(await this.cipher.decrypt(data)) as Partial<Record<"provider" | "secrets", unknown>>;
      const { provider } = parseProviderSettings({ provider: raw.provider, region: "us-east-1" });
      return { provider, secrets: cleanSecrets(raw.secrets) };
    } catch {
      // Nothing is logged: the error could quote the clear text.
      return null;
    }
  }

  /** Writes the secrets then the settings; if the settings fail, the old secrets are put back. */
  private async commit(next: StoredSettings, secret: StoredSecrets | null, replaced: boolean): Promise<void> {
    // An undecryptable file is left alone unless the user gave new secrets or changed provider.
    const providerChanged = this.stored.settings?.provider !== next.settings?.provider;
    const touch = this.undecryptable ? replaced || providerChanged : replaced || secret !== this.secret;
    const encrypted = touch && secret !== null ? await this.encrypt(secret) : null;
    await this.write(async () => {
      if (!touch) {
        await this.writeSettings(next);
        return;
      }
      const before = await readCappedBuffer(this.secretsFile, MAX_FILE_BYTES);
      if (this.undecryptable && before !== null) {
        // A copy: the original stays in place until the atomic write replaces it.
        await copyBackUp(this.secretsFile);
      }
      await this.putSecrets(encrypted);
      try {
        await this.writeSettings(next);
      } catch (error) {
        // Best effort: the secrets name their provider, so a failure here still fails closed.
        await this.putSecrets(before).catch(() => undefined);
        throw error;
      }
    });
    this.stored = next;
    if (touch) {
      this.secret = secret;
      this.undecryptable = false;
    }
  }

  private async encrypt(secret: StoredSecrets): Promise<Buffer> {
    const refused = "Encryption is not available on this computer, so the key was not saved.";
    try {
      if (!(await this.cipher.isAvailable())) {
        throw new ConfigError(refused);
      }
      return await this.cipher.encrypt(JSON.stringify(secret));
    } catch {
      throw new ConfigError(refused);
    }
  }

  private async putSecrets(data: Buffer | null): Promise<void> {
    if (data !== null) {
      await writeAtomic(this.secretsFile, data);
      return;
    }
    await unlink(this.secretsFile).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    });
  }

  private async writeSettings(next: StoredSettings): Promise<void> {
    const file = { provider: next.settings, accounts: next.accounts, ...(next.mcp ? { mcp: true } : {}), ...(next.mcpAsk ? { mcpAsk: true } : {}) };
    const text = `${JSON.stringify(file, null, 2)}\n`;
    // Never write what `load` would refuse to read: that would lock the store for good.
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
      throw new ConfigError(SAVE_MESSAGE);
    }
    await writeAtomic(this.settingsFile, text);
  }

  private async write(job: () => Promise<void>): Promise<void> {
    try {
      await job();
    } catch (cause) {
      throw new ConfigError(SAVE_MESSAGE, { cause });
    }
  }

  /** Runs one edit at a time. */
  private edit(change: () => Promise<void>): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.locked !== null) {
        throw new ConfigError(this.locked);
      }
      // An edit keeps, replaces or backs up the saved key: it has to know which.
      await this.unlock();
      await change();
    };
    return this.queue(run);
  }
}
