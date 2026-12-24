import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Conversation } from "../../shared/agent-types";
import { AgentFiles, AgentFilesError } from "./agent-files";
import { UNKNOWN_SOURCE } from "../../shared/agent-policy";

const NOWHERE = { visitedOrigins: [], taintedOrigins: [] };
let root: string;
let dir: string;
let files: AgentFiles;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chipper-agent-files-"));
  dir = join(root, "agent");
  files = new AgentFiles(dir);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function full(): Conversation {
  return {
    ...files.create("Find my last invoice"),
    visitedOrigins: ["https://shop.example"],
    taintedOrigins: ["https://mail.example"],
    messages: [
      { role: "user", text: "Find my last invoice" },
      { role: "assistant", text: "Done." },
    ],
    steps: [
      {
        at: "2026-12-22T10:00:00.000Z",
        tool: "click",
        site: "https://shop.example",
        element: { role: "button", name: "Open", position: "1 of 2" },
        summary: "Clicked Open",
        status: "done",
      },
      { at: "2026-12-22T10:00:01.000Z", tool: "wait", site: null, element: null, summary: "Waited", status: "failed" },
    ],
    tokens: { input: 12, output: 3 },
  };
}

const path = (id: string): string => join(dir, "conversations", `${id}.json`);
const mode = async (file: string): Promise<number> => (await stat(file)).mode & 0o777;

describe("AgentFiles conversations", () => {
  it("round-trips a conversation with its tainted origins", async () => {
    const conversation = full();
    await files.save(conversation);
    expect(await new AgentFiles(dir).get(conversation.id)).toEqual(conversation);
    expect(await files.list()).toEqual([
      { id: conversation.id, title: conversation.title, createdAt: conversation.createdAt, readable: true },
    ]);
  });

  it("titles a conversation with 60 clean characters of the first prompt", () => {
    expect(files.create(`  Read\n\u202Ethis\u0000 ${"é".repeat(80)}`).title).toBe(`Read this ${"é".repeat(50)}`);
    expect(Array.from(files.create("😀".repeat(80)).title)).toHaveLength(60);
    expect(files.create(" \n ").title).toBe("New conversation");
  });

  it("lists nothing and finds nothing in a new profile", async () => {
    expect(await files.list()).toEqual([]);
    expect(await files.get(files.create("x").id)).toBeNull();
  });

  it("lists the newest conversation first", async () => {
    const older = { ...files.create("older"), createdAt: "2026-01-01T00:00:00.000Z" };
    const newer = { ...files.create("newer"), createdAt: "2026-02-01T00:00:00.000Z" };
    await files.save(older);
    await files.save(newer);
    expect((await files.list()).map((entry) => entry.title)).toEqual(["newer", "older"]);
  });

  it("refuses an id that is not a uuid", async () => {
    await writeFile(join(root, "x"), "kept");
    for (const id of ["../../x", "", "a".repeat(36)]) {
      await expect(files.get(id)).rejects.toThrow(AgentFilesError);
      await expect(files.delete(id)).rejects.toThrow(AgentFilesError);
      await expect(files.save({ ...full(), id })).rejects.toThrow(AgentFilesError);
    }
    expect(await readFile(join(root, "x"), "utf8")).toBe("kept");
  });

  it.each([
    ["broken JSON", (): string => "{"],
    ["another shape", (): string => "{}"],
    ["another id", (): string => JSON.stringify(full())],
    ["no tainted origins", (c: Conversation): string => JSON.stringify({ ...c, taintedOrigins: undefined })],
    ["an unknown tool", (c: Conversation): string => JSON.stringify({ ...c, steps: [{ ...full().steps[0], tool: "shell" }] })],
    ["a file over 2 MiB", (c: Conversation): string => `${JSON.stringify(c)}${" ".repeat(2 * 1024 * 1024)}`],
  ])("a corrupt conversation is listed as unreadable and save does not overwrite it: %s", async (_name, content) => {
    const conversation = full();
    const text = content(conversation);
    await mkdir(join(dir, "conversations"), { recursive: true });
    await writeFile(path(conversation.id), text);
    expect(await files.list()).toEqual([
      { id: conversation.id, title: "Unreadable conversation", createdAt: "", readable: false },
    ]);
    expect(await files.get(conversation.id)).toBeNull();
    await expect(files.save(conversation)).rejects.toThrow(AgentFilesError);
    expect(await readFile(path(conversation.id), "utf8")).toBe(text);
  });

  it("refuses to save what it could not read back", async () => {
    const conversation = full();
    await files.save(conversation);
    const tooLong = { ...conversation, messages: [{ role: "user" as const, text: "a".repeat(2 * 1024 * 1024) }] };
    await expect(files.save(tooLong)).rejects.toThrow(AgentFilesError);
    await expect(files.save({ ...conversation, tokens: { input: Number.NaN, output: 0 } })).rejects.toThrow(AgentFilesError);
    expect(await files.get(conversation.id)).toEqual(conversation);
  });

  it("deletes a conversation, readable or not", async () => {
    const conversation = full();
    await files.save(conversation);
    await writeFile(path(conversation.id), "{");
    await files.delete(conversation.id);
    await files.delete(conversation.id);
    expect(await files.list()).toEqual([]);
  });
});

describe("AgentFiles memory", () => {
  const memoryFile = (): string => join(dir, "memory", "AGENTS.md");

  it("is empty at first and keeps every note", async () => {
    expect(await files.memory()).toBe("");
    await Promise.all([files.appendMemory("Prefers euros", NOWHERE), files.appendMemory("  Lives in Lyon\n", NOWHERE)]);
    expect(await new AgentFiles(dir).memory()).toBe("Prefers euros\nLives in Lyon\n");
  });

  it("keeps where the notes come from", async () => {
    await files.appendMemory("a", { visitedOrigins: ["https://a.test"], taintedOrigins: [] });
    await files.appendMemory("b", { visitedOrigins: ["https://a.test"], taintedOrigins: ["https://bank.test"] });
    expect(await new AgentFiles(dir).memoryOrigins()).toEqual({ visitedOrigins: ["https://a.test"], taintedOrigins: ["https://bank.test"] });
  });

  it("reads notes written before their origins were kept, and forgets the origins with the notes", async () => {
    await mkdir(join(dir, "memory"), { recursive: true });
    await writeFile(memoryFile(), "old note\n");
    expect(await files.memory()).toBe("old note\n");
    // Where they come from is not known: they may hold what was read on an account.
    expect(await files.memoryOrigins()).toEqual({ visitedOrigins: [], taintedOrigins: [UNKNOWN_SOURCE] });
    await files.appendMemory("new", { visitedOrigins: [], taintedOrigins: ["https://bank.test"] });
    // A note added to them does not tell where the old ones come from.
    expect((await files.memoryOrigins()).taintedOrigins).toEqual([UNKNOWN_SOURCE, "https://bank.test"]);
    await rm(memoryFile());
    expect(await files.memoryOrigins()).toEqual(NOWHERE);
  });

  it("forgets everything when asked, even what it cannot read", async () => {
    await files.appendMemory("a", { visitedOrigins: [], taintedOrigins: ["https://bank.test"] });
    await writeFile(join(dir, "memory", "origins.json"), "not json");
    await files.clearMemory();
    expect(await files.memory()).toBe("");
    expect(await files.memoryOrigins()).toEqual(NOWHERE);
    await files.clearMemory();
    await files.appendMemory("b", NOWHERE);
    expect(await files.memory()).toBe("b\n");
  });

  it("leaves origins it cannot read as they are, and takes no note", async () => {
    await files.appendMemory("a", NOWHERE);
    const origins = join(dir, "memory", "origins.json");
    await writeFile(origins, "not json");
    await expect(files.memoryOrigins()).rejects.toThrow(AgentFilesError);
    await expect(files.appendMemory("b", NOWHERE)).rejects.toThrow(AgentFilesError);
    expect(await readFile(origins, "utf8")).toBe("not json");
    expect(await files.memory()).toBe("a\n");
  });

  it("memory over 64 KiB is refused", async () => {
    await files.appendMemory("a".repeat(60 * 1024), NOWHERE);
    const before = await files.memory();
    await expect(files.appendMemory("é".repeat(3 * 1024), NOWHERE)).rejects.toThrow(AgentFilesError);
    expect(await files.memory()).toBe(before);
  });

  it("leaves a memory file it cannot read as it is", async () => {
    await mkdir(join(dir, "memory"), { recursive: true });
    const text = "a".repeat(64 * 1024 + 1);
    await writeFile(memoryFile(), text);
    await expect(files.memory()).rejects.toThrow(AgentFilesError);
    await expect(files.appendMemory("note", NOWHERE)).rejects.toThrow(AgentFilesError);
    expect(await readFile(memoryFile(), "utf8")).toBe(text);
  });
});

describe("AgentFiles reports", () => {
  it("names a report after the day and its title, and reads it back", async () => {
    const saved = await files.saveReport("Dépenses d'été", "# Total\n");
    expect(saved.name).toMatch(/^\d{4}-\d{2}-\d{2}-depenses-d-ete\.md$/u);
    expect(saved.path).toBe(join(dir, "reports", saved.name));
    expect(await files.report(saved.name)).toBe("# Total\n");
  });

  it("a report title cannot escape the reports folder", async () => {
    for (const title of ["../../x", "/etc/passwd", "..", "a\u0000b", "x".repeat(500), "日本"]) {
      const saved = await files.saveReport(title, "text");
      expect(saved.name).toMatch(/^\d{4}-\d{2}-\d{2}-[a-z0-9-]{1,64}\.md$/u);
      expect(saved.path).toBe(join(dir, "reports", saved.name));
    }
    expect(await readdir(dir)).toEqual(["reports"]);
    expect(await readdir(root)).toEqual(["agent"]);
  });

  it("two reports with one title make two files", async () => {
    const [first, second] = await Promise.all([files.saveReport("Same", "one"), files.saveReport("Same", "two")]);
    expect(second.name).not.toBe(first.name);
    expect(await files.report(first.name)).toBe("one");
    expect(await files.report(second.name)).toBe("two");
  });

  it("does not replace a symlink that holds the name", async () => {
    const first = await files.saveReport("Same", "one");
    await rm(first.path);
    await symlink(join(root, "nowhere"), first.path);
    expect((await files.saveReport("Same", "two")).name).not.toBe(first.name);
  });

  it("refuses a report over 1 MiB", async () => {
    await expect(files.saveReport("Big", "é".repeat(512 * 1024 + 1))).rejects.toThrow(AgentFilesError);
    const saved = await files.saveReport("Big", "a".repeat(1024 * 1024));
    expect(await files.report(saved.name)).toHaveLength(1024 * 1024);
  });

  it("reads nothing but a report", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "secret.md"), "secret");
    expect(await files.report("../secret.md")).toBeNull();
    expect(await files.report("2026-12-22-missing.md")).toBeNull();
  });
});

describe("AgentFiles privacy", () => {
  it("files are 0600", async () => {
    const conversation = full();
    await files.save(conversation);
    await files.appendMemory("note", NOWHERE);
    const report = await files.saveReport("Title", "text");
    for (const file of [path(conversation.id), join(dir, "memory", "AGENTS.md"), report.path]) {
      expect(await mode(file)).toBe(0o600);
    }
    for (const folder of ["conversations", "memory", "reports"]) {
      expect(await mode(join(dir, folder))).toBe(0o700);
    }
  });
});
