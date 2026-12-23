/**
 * The approvals the user made permanent ("Always"), in `<profile>/agent/approvals.json`.
 *
 * Fail closed: a file that cannot be read, or holds one rule that is not understood, *locks* the
 * store: it lists nothing, so the agent asks every time, and refuses every edit, so the file is
 * kept as it is.
 */

import { join } from "node:path";
import type { ActionKind, Amount, ApprovalRule, AskReason, RequestRule } from "../../shared/agent-types";
import { isMaxAmount, isSameAction, MAX_RULE_CHARS, MAX_VARIABLE } from "../../shared/approval-rule";
import { isMethod, MAX_HOLES } from "../../shared/request";
import { readCapped, writeAtomic } from "../fs-util";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_RULES = 500;
const MAX_ACCOUNTS = 500;
const ON_PAGE: readonly AskReason[] = ["leaves-account", "purchase", "write", "form-submit", "unknown-control"];
/** What each action may be asked about. */
const REASONS: ReadonlyMap<unknown, readonly unknown[]> = new Map<ActionKind, readonly AskReason[]>([
  ["open_url", ["leaves-account", "composed-url", "purchase", "write"]],
  ["click", ON_PAGE],
  ["press_key", ON_PAGE],
  ["type", ON_PAGE],
  ["select", ON_PAGE],
  ["remember", ["memory"]],
  ["request", ["leaves-account", "purchase", "write", "unseen-request", "unseen-reference"]],
]);
/** What they put in the page or the notes is only in the hash. */
const PINNED: ReadonlySet<unknown> = new Set<ActionKind>(["type", "select", "remember"]);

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

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isTexts(value: unknown, max: number): value is readonly string[] {
  return Array.isArray(value) && value.length <= max && value.every(isText);
}

/** `null`: it is not understood. */
function parseRequestRule(raw: unknown): RequestRule | null {
  const { method, address, operation, variable, labels, unseen = [], fingerprint } = (raw ?? {}) as Record<string, unknown>;
  if (
    !isMethod(method) || !isText(address) || !(operation === null || isText(operation)) || !isTexts(variable, MAX_VARIABLE) ||
    !variable.every((at) => /^\/(?:query\/|body(?:\/|$))/u.test(at)) || !isTexts(labels, MAX_VARIABLE) || labels.length !== variable.length ||
    !isTexts(unseen, MAX_HOLES) || !unseen.every(isHash) || !isHash(fingerprint)
  ) {
    return null;
  }
  return { method, address, operation, variable: [...variable], labels: [...labels], unseen: [...unseen], fingerprint };
}

/** A checked copy of one stored rule. Throws on any doubt. What older files do not have is read as nothing. */
function parseRule(raw: unknown): ApprovalRule {
  const fields = (raw ?? {}) as Record<string, unknown>;
  const { id, kind, reason, origin, path, role, name, maxAmount, accounts = [], pin = null, covers = "", createdAt } = fields;
  const max = parseMaxAmount(maxAmount);
  const request = parseRequestRule(fields.request);
  const isRequest = kind === "request";
  const placeFits = kind === "remember" ? origin === "" && path === "" : isText(origin) && isWebOrigin(origin) && isText(path) && ((isRequest && path === "") || path.startsWith("/"));
  const partFits = isRequest ? request !== null : (fields.request ?? null) === null;
  if (
    !isText(id) || id === "" || REASONS.get(kind)?.includes(reason) !== true || !placeFits || !isText(role) || !isText(name) || !isText(createdAt) ||
    !(maxAmount === null || max !== null) || !isTexts(accounts, MAX_ACCOUNTS) || !accounts.every(isWebOrigin) || (accounts.length > 0) !== (reason === "leaves-account") ||
    !(isHash(pin) || (pin === null && !PINNED.has(kind))) || !isText(covers) || !partFits
  ) {
    throw new ApprovalError(LOCKED_MESSAGE);
  }
  return {
    id, kind: kind as ActionKind, reason: reason as AskReason, origin: origin as string, path: path as string, role, name,
    maxAmount: max, accounts: [...accounts], pin, covers, request: isRequest ? request : null, createdAt,
  };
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
