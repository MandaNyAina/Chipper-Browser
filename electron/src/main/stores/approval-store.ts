/**
 * The approvals the user made permanent ("Always"), in `<profile>/agent/approvals.json`.
 *
 * Fail closed: a file that cannot be read, or holds one rule that is not understood, *locks* the
 * store: it lists nothing, so the agent asks every time, and refuses every edit, so the file is
 * kept as it is.
 */

import { join } from "node:path";
import { isMaxAmount, isSameAction, MAX_RULE_CHARS, REMEMBERABLE_REASONS } from "../../shared/agent-policy";
import type { ActionKind, Amount, ApprovalRule, AskReason } from "../../shared/agent-types";
import { readCapped, writeAtomic } from "../fs-util";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_RULES = 500;
/** No `remember`: writing to the memory always asks. */
const KINDS: ReadonlySet<unknown> = new Set<ActionKind>(["open_url", "click", "type", "select", "press_key"]);
const REASONS: ReadonlySet<unknown> = REMEMBERABLE_REASONS;

const LOCKED_MESSAGE = "The saved approvals could not be read, so they are left untouched.";
const SAVE_MESSAGE = "The approvals could not be saved, so nothing was changed.";

/** A change the store refused. `message` is shown to the user. */
export class ApprovalError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ApprovalError";
  }
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_RULE_CHARS;
}

function isWebOrigin(text: string): boolean {
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === text;
  } catch {
    return false;
  }
}

function parseMaxAmount(raw: unknown): Amount | null {
  const { value, currency } = (raw ?? {}) as Record<string, unknown>;
  if (typeof value !== "number" || typeof currency !== "string") {
    return null;
  }
  return isMaxAmount({ value, currency }) ? { value, currency } : null;
}

/** A checked copy of one stored rule. Throws on any doubt. */
function parseRule(raw: unknown): ApprovalRule {
  const { id, kind, reason, origin, path, role, name, maxAmount, createdAt } = (raw ?? {}) as Record<string, unknown>;
  const max = parseMaxAmount(maxAmount);
  const amountFits = reason === "purchase" ? max !== null : maxAmount === null;
  if (
    !isText(id) || id === "" || !KINDS.has(kind) || !REASONS.has(reason) || !isText(origin) || !isWebOrigin(origin) ||
    !isText(path) || !path.startsWith("/") || !isText(role) || !isText(name) || !isText(createdAt) || !amountFits
  ) {
    throw new ApprovalError(LOCKED_MESSAGE);
  }
  return { id, kind: kind as ActionKind, reason: reason as AskReason, origin, path, role, name, maxAmount: max, createdAt };
}

function parseRules(text: string): readonly ApprovalRule[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data) || data.length > MAX_RULES) {
    throw new ApprovalError(LOCKED_MESSAGE);
  }
  const rules = (data as readonly unknown[]).map(parseRule);
  // Revoking one of two rules that share an id would silently revoke both, or neither.
  if (new Set(rules.map((rule) => rule.id)).size !== rules.length) {
    throw new ApprovalError(LOCKED_MESSAGE);
  }
  return rules;
}

/** The file-backed approvals. Create it, `await load()`, then read and edit. */
export class ApprovalStore {
  private rules: readonly ApprovalRule[] = [];
  private locked: string | null = "The saved approvals are not loaded yet.";
  private pending: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(dir: string) {
    this.file = join(dir, "approvals.json");
  }

  /** Reads the file. A missing file is an empty list. Never writes. */
  async load(): Promise<void> {
    try {
      const text = await readCapped(this.file, MAX_FILE_BYTES);
      this.rules = text === null ? [] : parseRules(text);
      this.locked = null;
    } catch {
      this.rules = [];
      this.locked = LOCKED_MESSAGE;
    }
  }

  /** Why nothing is listed and edits are refused, or `null`. */
  get lockedReason(): string | null {
    return this.locked;
  }

  list(): readonly ApprovalRule[] {
    return this.rules;
  }

  /** Adds a rule. It replaces the one about the same action, so a lower maximum takes effect. */
  add(rule: ApprovalRule): Promise<void> {
    return this.edit(() => {
      const added = this.check(rule);
      return [...this.rules.filter((old) => old.id !== added.id && !isSameAction(old, added)), added];
    });
  }

  /** Revokes a rule. An unknown id changes nothing. */
  remove(id: string): Promise<void> {
    return this.edit(() => this.rules.filter((rule) => rule.id !== id));
  }

  private check(rule: ApprovalRule): ApprovalRule {
    try {
      return parseRule(rule);
    } catch (cause) {
      throw new ApprovalError("This approval cannot be saved.", { cause });
    }
  }

  private async save(next: readonly ApprovalRule[]): Promise<void> {
    const text = `${JSON.stringify(next, null, 2)}\n`;
    // Never write what `load` would refuse to read: that would lock the store for good.
    if (next.length > MAX_RULES || Buffer.byteLength(text) > MAX_FILE_BYTES) {
      throw new ApprovalError("There are too many saved approvals. Remove some first.");
    }
    try {
      await writeAtomic(this.file, text);
    } catch (cause) {
      throw new ApprovalError(SAVE_MESSAGE, { cause });
    }
    this.rules = next;
  }

  /** Runs one edit at a time. */
  private edit(change: () => readonly ApprovalRule[]): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.locked !== null) {
        throw new ApprovalError(this.locked);
      }
      await this.save(change());
    };
    const result = this.pending.then(run, run);
    this.pending = result.catch(() => undefined);
    return result;
  }
}
