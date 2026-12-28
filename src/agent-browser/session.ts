/**
 * The one session of an agent. It is that of a program connected to the everyday browser, with the same
 * engine, but nobody is asked: it may only go to the preview, and there everything is allowed.
 * What it answers never holds a value of a test account.
 */

import { type Entry, LibraryError, type RunResult, type Viewport } from "../shared/library";
import type { McpCall } from "../shared/mcp";
import type { PageDialog } from "../main/agent/frames";
import { type ExternalDeps, type ExternalHost, type ExternalResult, ExternalSession, said } from "../main/agent/external";
import type { AgentTab } from "../main/agent/gate";
import { visible } from "../main/agent/look";
import { Replays } from "../main/agent/replays";
import { type Accounts, masker } from "../shared/preview-accounts";
import type { PreviewLaunch } from "../shared/preview-launch";
import { clipText } from "../shared/text";
import type { LibraryStore } from "../main/stores/library-store";

export const FIRST_SIZE: Viewport = { width: 1440, height: 900 };
const MAX_NOTES = 10;
const MAX_NOTE_CHARS = 500;
const SIZE_CHANGED = "The size of the page changed while this was recorded, and a test has one size: call new_recording and record it again.";
const HOLDS_ACCOUNT = "It holds a value of a test account, which is never saved: fill that field with fill_account.";

/** What pages did that the agent did not ask for, until its next answer. */
export class Notes {
  private readonly notes: string[] = [];
  private left = 0;

  constructor(private readonly changed: () => void = () => undefined) {}

  add(note: string): void {
    const text = clipText(visible(note).replace(/\s+/gu, " "), MAX_NOTE_CHARS);
    if (this.notes.includes(text)) {
      return;
    }
    if (this.notes.length < MAX_NOTES) {
      this.notes.push(text);
      this.changed();
    } else {
      this.left += 1;
    }
  }

  dialog({ type, message }: PageDialog): void {
    this.add(`The page opened a dialog (${type}), which was ${type === "prompt" ? "refused" : "accepted"}: ${JSON.stringify(message)}`);
  }

  /** Only the site: an address may hold anything. */
  refused(url: string, isPage: boolean): void {
    const site = URL.canParse(url) ? new URL(url).origin : "an address that cannot be read";
    this.add(isPage ? `The page tried to open ${site}, which is not the preview: it was refused.` : `The page asked ${site} for something, which this browser does not reach: it was refused.`);
  }

  take(): string[] {
    const more = this.left === 0 ? [] : [`${String(this.left)} more were left out.`];
    this.left = 0;
    return [...this.notes.splice(0), ...more];
  }
}

export interface PreviewDeps {
  readonly launch: PreviewLaunch;
  readonly accounts: Accounts;
  readonly library: Pick<LibraryStore, "add" | "get" | "list" | "setLastRun">;
  readonly notes: Notes;
  readonly tabs: { open(size: Viewport, isFresh: boolean): AgentTab; resize(size: Viewport): Promise<void> };
  readonly changed: () => void;
}

/** The parts of the everyday browser that are about its user: there is none here. */
function hostOf({ launch, accounts, library, tabs, changed }: PreviewDeps, sizeOf: () => Viewport): ExternalHost {
  const mask = masker(accounts);
  const uncertain = new Set<string>();
  const refuse = (): Promise<never> => Promise.reject(new LibraryError("There is no such thing in this browser."));
  const deps: ExternalDeps = {
    openTab: () => tabs.open(sizeOf(), false),
    library,
    allowLoopback: { only: launch.preview },
    profileDir: launch.profile,
    settings: { view: () => ({ settings: null, hasSecret: false, secretUnreadable: false, accounts: [], lockedReason: null, mcp: true, mcpAsk: false }) },
    approvals: { list: () => [], lockedReason: null },
    files: {
      create: (title) => ({ id: "preview", title, createdAt: new Date().toISOString(), visitedOrigins: [], taintedOrigins: [], messages: [], steps: [], tokens: { input: 0, output: 0 } }),
      appendMemory: refuse,
      saveReport: refuse,
    },
  };
  const replays = new Replays({
    ...deps,
    // What a run read of the pages is kept in a file.
    library: { get: (id) => library.get(id), setLastRun: (id, result) => library.setLastRun(id, maskedRun(result, mask)) },
    uncertain,
    openTab: (size = FIRST_SIZE) => tabs.open(size, true),
    account: (name) => accounts.get(name),
    changed,
  });
  return { deps, isAutonomous: true, uncertain, tainted: new Set(), replays, previous: () => Promise.resolve(), take: () => undefined, give: () => undefined, forget: () => undefined, changed };
}

function maskedRun(result: RunResult, mask: (text: string) => string): RunResult {
  return { ...result, reads: Object.fromEntries(Object.entries(result.reads).map(([name, text]) => [name, mask(text)])) };
}

/** The engine speaks of a user who fills the secret fields: here the agent does, by a name. */
function forAgent(content: string): string {
  return content.replaceAll("only the user may fill it", "only fill_account may fill it");
}

export class PreviewSession extends ExternalSession {
  private readonly mask: (text: string) => string;
  private readonly size: { now: Viewport; hasChanged: boolean };

  constructor(private readonly preview: PreviewDeps) {
    const size = { now: FIRST_SIZE, hasChanged: false };
    super(hostOf(preview, () => size.now), () => undefined);
    this.size = size;
    this.mask = masker(preview.accounts);
  }

  /** The last thing done, for the user. */
  get lastDone(): string {
    return this.mask(this.last ?? "");
  }

  override async call(id: string | number, call: Exclude<McpCall, { kind: "guide" }>): Promise<ExternalResult> {
    const { ok, content, image } = await super.call(id, call);
    const notes = this.preview.notes.take().map((note) => `Note: ${note}`);
    this.preview.changed();
    return { ok, content: this.mask([forAgent(content), ...notes].join("\n")), image };
  }

  protected override carry(call: Exclude<McpCall, { kind: "guide" }>): Promise<ExternalResult> {
    switch (call.kind) {
      case "set_viewport":
        return this.resize(call.size);
      case "fill_account":
        return this.fill(call);
      case "new_recording":
        this.size.hasChanged = false;
        return super.carry(call);
      case "export_test":
        return this.export({ ...call, folder: this.preview.launch.exports }, { acceptsDialogs: true });
      default:
        return super.carry(call);
    }
  }

  private async resize(size: Viewport): Promise<ExternalResult> {
    const { now } = this.size;
    const isSame = now.width === size.width && now.height === size.height;
    if (!isSame) {
      this.size.hasChanged ||= this.recorder.length > 0;
      this.size.now = size;
      await this.preview.tabs.resize(size);
    }
    const again = this.size.hasChanged ? ` ${SIZE_CHANGED}` : "";
    return said(`The page is ${String(size.width)} wide and ${String(size.height)} high. Take a new snapshot.${again}`);
  }

  private async fill({ ref, name }: Extract<McpCall, { kind: "fill_account" }>): Promise<ExternalResult> {
    const value = this.preview.accounts.get(name);
    if (value === undefined) {
      return said("There is no value of a test account with this name. The description of fill_account lists the names.", false);
    }
    const { ok, content, step } = await this.tools.fillAccount(ref, name, value);
    this.last = step.summary;
    return said(content, ok);
  }

  protected override finished(entry: Entry): Entry {
    if (this.size.hasChanged) {
      throw new LibraryError(SIZE_CHANGED);
    }
    const made: Entry = { ...entry, viewport: this.size.now };
    const text = JSON.stringify(made);
    if (this.mask(text) !== text) {
      throw new LibraryError(HOLDS_ACCOUNT);
    }
    return made;
  }
}
