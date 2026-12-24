/**
 * What the Ask agent keeps in `<profile>/agent`: conversations, its memory and its reports.
 *
 * Fail closed: a file that cannot be read is never overwritten, and nothing is written that could
 * not be read back within its cap. Titles and names may come from hostile pages, so file names are
 * built only from a random id or from `[a-z0-9-]`.
 */

import { randomUUID } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { UNKNOWN_SOURCE } from "../../shared/agent-policy";
import { TOOL_NAMES } from "../../shared/agent-protocol";
import type { Conversation, Step } from "../../shared/agent-types";
import { readCapped, writeAtomic, serialQueue, isNotFound } from "../fs-util";

const MAX_CONVERSATION_BYTES = 2 * 1024 * 1024;
const MAX_MEMORY_BYTES = 64 * 1024;
const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_TITLE_CHARS = 60;
const MAX_SLUG_CHARS = 60;
/** Most reports of one day with one title. */
const MAX_SAME_NAME = 1000;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
/** Room for the date, the slug and a `-1000` suffix. */
const REPORT_NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9-]{1,65}\.md$/u;

/** A change or a read the store refused. `message` is shown to the user. */
export class AgentFilesError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentFilesError";
  }
}

/** The sites the conversations had been on when their notes were remembered. */
export type NoteOrigins = Readonly<Pick<Conversation, "visitedOrigins" | "taintedOrigins">>;

const NO_ORIGINS: NoteOrigins = { visitedOrigins: [], taintedOrigins: [] };
/** Notes written before their origins were kept: they may hold what was read on an account. */
const UNKNOWN_ORIGINS: NoteOrigins = { visitedOrigins: [], taintedOrigins: [UNKNOWN_SOURCE] };

export interface ConversationSummary {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly readable: boolean;
}

function checkId(id: string): string {
  if (!UUID.test(id)) {
    throw new AgentFilesError("This is not a conversation id.");
  }
  return id;
}

type Fields = Readonly<Record<string, unknown>>;

function fields(raw: unknown): Fields {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("not an object");
  }
  return raw as Fields;
}

function list<T>(raw: unknown, item: (value: unknown) => T): T[] {
  if (!Array.isArray(raw)) {
    throw new Error("not a list");
  }
  return (raw as readonly unknown[]).map(item);
}

function text(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("not a string");
  }
  return raw;
}

function count(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new Error("not a count");
  }
  return raw;
}

function oneOf<T extends string>(raw: unknown, allowed: readonly T[]): T {
  const found = allowed.find((item) => item === raw);
  if (found === undefined) {
    throw new Error("unknown value");
  }
  return found;
}

function parseElement(raw: unknown): Step["element"] {
  if (raw === null) {
    return null;
  }
  const { role, name, position } = fields(raw);
  return { role: text(role), name: text(name), position: text(position) };
}

function parseStep(raw: unknown): Step {
  const { at, tool, site, element, summary, status } = fields(raw);
  return {
    at: text(at),
    tool: oneOf(tool, TOOL_NAMES),
    site: site === null ? null : text(site),
    element: parseElement(element),
    summary: text(summary),
    status: oneOf(status, ["done", "refused", "failed"]),
  };
}

function parseMessage(raw: unknown): Conversation["messages"][number] {
  const message = fields(raw);
  return { role: oneOf(message.role, ["user", "assistant"]), text: text(message.text) };
}

/** A checked copy of a stored conversation. Throws on any doubt. */
function parseConversation(json: string, id: string): Conversation {
  const data = fields(JSON.parse(json));
  if (data.id !== id) {
    throw new Error("another conversation");
  }
  const tokens = fields(data.tokens);
  return {
    id,
    title: text(data.title),
    createdAt: text(data.createdAt),
    visitedOrigins: list(data.visitedOrigins, text),
    taintedOrigins: list(data.taintedOrigins, text),
    messages: list(data.messages, parseMessage),
    steps: list(data.steps, parseStep),
    tokens: { input: count(tokens.input), output: count(tokens.output) },
  };
}

function parseOrigins(json: string): NoteOrigins {
  const data = fields(JSON.parse(json));
  return { visitedOrigins: list(data.visitedOrigins, text), taintedOrigins: list(data.taintedOrigins, text) };
}

/** One line of at most 60 characters, without the characters that reorder what is shown. */
function titleOf(prompt: string): string {
  const oneLine = prompt.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim();
  return Array.from(oneLine).slice(0, MAX_TITLE_CHARS).join("").trim() || "New conversation";
}

function slugOf(title: string): string {
  const slug = title
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-/u, "")
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-$/u, "");
  return slug || "report";
}

/** Today in the user's time zone, `YYYY-MM-DD`. */
function today(): string {
  const now = new Date();
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${String(now.getFullYear())}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** Whether something, a dangling symlink included, holds this path. */
async function taken(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }
    throw error;
  }
}

/** The files of the agent. Writes run one at a time. */
export class AgentFiles {
  private readonly queue = serialQueue();

  constructor(private readonly dir: string) {}

  /** A new conversation. Nothing is written until `save`. */
  create(firstPrompt: string): Conversation {
    return {
      id: randomUUID(),
      title: titleOf(firstPrompt),
      createdAt: new Date().toISOString(),
      visitedOrigins: [],
      taintedOrigins: [],
      messages: [],
      steps: [],
      tokens: { input: 0, output: 0 },
    };
  }

  /** Writes the conversation as it is now. */
  async save(c: Conversation): Promise<void> {
    const id = checkId(c.id);
    // Serialized now: the caller keeps updating the object while earlier writes run.
    const json = `${JSON.stringify(c)}\n`;
    if (Buffer.byteLength(json) > MAX_CONVERSATION_BYTES) {
      throw new AgentFilesError("This conversation is too long to be saved. Start a new one.");
    }
    try {
      parseConversation(json, id);
    } catch (cause) {
      throw new AgentFilesError("This conversation cannot be saved.", { cause });
    }
    await this.queue(async () => {
      try {
        await this.read(id);
      } catch (cause) {
        throw new AgentFilesError("The saved conversation could not be read, so it is left untouched.", { cause });
      }
      await writeAtomic(this.conversationFile(id), json);
    });
  }

  /** `null` when there is no such conversation or its file cannot be read. */
  async get(id: string): Promise<Conversation | null> {
    checkId(id);
    try {
      return await this.read(id);
    } catch {
      return null;
    }
  }

  /** Newest first, the unreadable ones last. */
  async list(): Promise<ConversationSummary[]> {
    let names: string[];
    try {
      names = await readdir(join(this.dir, "conversations"));
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
    const found: ConversationSummary[] = [];
    // One at a time: each file may be 2 MiB.
    for (const name of names) {
      const id = name.slice(0, -".json".length);
      if (!name.endsWith(".json") || !UUID.test(id)) {
        continue;
      }
      const c = await this.get(id);
      found.push(
        c === null
          ? { id, title: "Unreadable conversation", createdAt: "", readable: false }
          : { id, title: c.title, createdAt: c.createdAt, readable: true },
      );
    }
    return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Removes a conversation, even an unreadable one: the user asked. */
  async delete(id: string): Promise<void> {
    checkId(id);
    await this.queue(async () => {
      try {
        await unlink(this.conversationFile(id));
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    });
  }

  /** What the agent was asked to remember, `""` at first. Throws if the file cannot be read. */
  async memory(): Promise<string> {
    try {
      return (await readCapped(this.memoryFile(), MAX_MEMORY_BYTES)) ?? "";
    } catch (cause) {
      throw new AgentFilesError("The agent's memory could not be read.", { cause });
    }
  }

  /**
   * Where the notes come from: a conversation that is given them has been told what was read there.
   * Notes written before this was kept have an unknown one. Throws if it cannot be known.
   */
  async memoryOrigins(): Promise<NoteOrigins> {
    return (await this.memory()) === "" ? NO_ORIGINS : this.storedOrigins();
  }

  appendMemory(note: string, from: NoteOrigins): Promise<void> {
    return this.queue(async () => {
      const before = await this.memory();
      const separator = before === "" || before.endsWith("\n") ? "" : "\n";
      const next = `${before}${separator}${note.trim()}\n`;
      if (Buffer.byteLength(next) > MAX_MEMORY_BYTES) {
        throw new AgentFilesError("The agent's memory is full.");
      }
      const known = await this.memoryOrigins();
      const union = (key: keyof NoteOrigins): string[] => [...new Set([...known[key], ...from[key]])];
      const origins = JSON.stringify({ visitedOrigins: union("visitedOrigins"), taintedOrigins: union("taintedOrigins") });
      if (Buffer.byteLength(origins) > MAX_MEMORY_BYTES) {
        throw new AgentFilesError("The agent's memory is full.");
      }
      // First: a note must never be there without where it comes from.
      await writeAtomic(this.originsFile(), origins);
      await writeAtomic(this.memoryFile(), next);
    });
  }

  /** Removes every note, even ones that cannot be read: the user asked. */
  clearMemory(): Promise<void> {
    return this.queue(async () => {
      // The notes first: they must never be there without where they come from.
      for (const file of [this.memoryFile(), this.originsFile()]) {
        await unlink(file).catch((error: unknown) => {
          if (!isNotFound(error)) {
            throw new AgentFilesError("The agent's memory could not be cleared.", { cause: error });
          }
        });
      }
    });
  }

  private async storedOrigins(): Promise<NoteOrigins> {
    try {
      const json = await readCapped(this.originsFile(), MAX_MEMORY_BYTES);
      return json === null ? UNKNOWN_ORIGINS : parseOrigins(json);
    } catch (cause) {
      throw new AgentFilesError("The agent's memory could not be read.", { cause });
    }
  }

  /** Writes a new report, never over an existing one. */
  async saveReport(title: string, markdown: string): Promise<{ name: string; path: string }> {
    if (Buffer.byteLength(markdown) > MAX_REPORT_BYTES) {
      throw new AgentFilesError("This report is too large to be saved.");
    }
    return this.queue(async () => {
      const stem = `${today()}-${slugOf(title)}`;
      for (let n = 1; n <= MAX_SAME_NAME; n += 1) {
        const name = n === 1 ? `${stem}.md` : `${stem}-${String(n)}.md`;
        const path = join(this.dir, "reports", name);
        if (!(await taken(path))) {
          await writeAtomic(path, markdown);
          return { name, path };
        }
      }
      throw new AgentFilesError("There are too many reports with this title.");
    });
  }

  /** Where a report is, or `null` when `name` is not the name of one. The file may be gone. */
  reportPath(name: string): string | null {
    return REPORT_NAME.test(name) ? join(this.dir, "reports", name) : null;
  }

  /** `null` when `name` is not the name of a report. */
  async report(name: string): Promise<string | null> {
    return REPORT_NAME.test(name) ? readCapped(join(this.dir, "reports", name), MAX_REPORT_BYTES) : null;
  }

  private conversationFile(id: string): string {
    return join(this.dir, "conversations", `${id}.json`);
  }

  private memoryFile(): string {
    return join(this.dir, "memory", "AGENTS.md");
  }

  private originsFile(): string {
    return join(this.dir, "memory", "origins.json");
  }

  /** `null` when missing; throws when the file cannot be read or is not understood. */
  private async read(id: string): Promise<Conversation | null> {
    const json = await readCapped(this.conversationFile(id), MAX_CONVERSATION_BYTES);
    return json === null ? null : parseConversation(json, id);
  }
}
