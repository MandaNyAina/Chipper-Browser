import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LibraryError, type Entry, type RunResult } from "../../shared/library";
import { LibraryStore } from "./library-store";

const entry: Entry = {
  version: 1,
  name: "../Check",
  kind: "test",
  description: "",
  params: [],
  needsUser: false,
  steps: [{ do: "open", url: "https://example.com/" }],
};
const run: RunResult = { status: "failed", step: 1, reason: "no element", reads: { total: "12" }, at: "2026-12-23T10:00:00.000Z" };
const ID = "00000000-0000-4000-8000-000000000000";

let dir: string;
let store: LibraryStore;
const library = (...parts: string[]): string => join(dir, "library", ...parts);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "library-"));
  store = new LibraryStore(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function plant(name: string, text: string): Promise<void> {
  await mkdir(library("runs"), { recursive: true });
  await writeFile(library(name), text);
}

describe("LibraryStore", () => {
  it("is empty at first", async () => {
    expect(await store.list()).toEqual([]);
    expect(await store.get(ID)).toBeNull();
  });

  it("gives back what was added, and its last run", async () => {
    const id = await store.add(entry);
    expect(await store.get(id)).toStrictEqual(entry);
    expect(await store.list()).toStrictEqual([{ id, entry, lastRun: null }]);
    await store.setLastRun(id, run);
    expect(await new LibraryStore(dir).list()).toStrictEqual([{ id, entry, lastRun: run }]);
  });

  it("keeps reads out of the entry file", async () => {
    const id = await store.add(entry);
    await store.setLastRun(id, run);
    expect(await readFile(library(`${id}.json`), "utf8")).not.toContain("total");
    expect(await readFile(library("runs", `${id}.json`), "utf8")).toContain("total");
  });

  it("gives two ids to two entries named alike, inside the library", async () => {
    const [a, b] = await Promise.all([store.add(entry), store.add(entry)]);
    expect(a).not.toBe(b);
    expect((await readdir(library())).sort()).toEqual([`${a}.json`, `${b}.json`].sort());
  });

  it.each([
    ["not JSON", "secret {"],
    ["an unknown version", JSON.stringify({ ...entry, version: 3 })],
    ["too large", JSON.stringify({ ...entry, description: "a".repeat(256 * 1024) })],
  ])("lists a file that is %s with its error and leaves it as is", async (_, text) => {
    await plant(`${ID}.json`, text);
    const [found, ...rest] = await store.list();
    expect(rest).toEqual([]);
    expect(found).toEqual({ id: ID, error: expect.any(String) as string });
    expect(JSON.stringify(found)).not.toContain("secret");
    const error = await store.get(ID).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(LibraryError);
    // A parser's own error quotes the file.
    expect((error as LibraryError).cause).toBeUndefined();
    await expect(store.setLastRun(ID, run)).rejects.toThrow(LibraryError);
    expect(await readFile(library(`${ID}.json`), "utf8")).toBe(text);
  });

  it("never overwrites a last run it cannot read", async () => {
    const id = await store.add(entry);
    await plant(join("runs", `${id}.json`), "garbage");
    // Said, not hidden: the results to come cannot be kept either.
    expect(await store.list()).toEqual([{ id, entry, lastRun: null, runError: expect.any(String) as string }]);
    await expect(store.lastRun(id)).rejects.toThrow("Deleting the entry clears it");
    await expect(store.setLastRun(id, run)).rejects.toThrow(LibraryError);
    expect(await readFile(library("runs", `${id}.json`), "utf8")).toBe("garbage");
  });

  it("tells that a last run is too large", async () => {
    const id = await store.add(entry);
    await plant(join("runs", `${id}.json`), JSON.stringify({ ...run, reads: { page: "a".repeat(256 * 1024) } }));
    expect(await store.list()).toEqual([{ id, entry, lastRun: null, runError: expect.any(String) as string }]);
  });

  it("gives the last run of one entry", async () => {
    const id = await store.add(entry);
    expect(await store.lastRun(id)).toBeNull();
    await store.setLastRun(id, run);
    expect(await store.lastRun(id)).toStrictEqual(run);
    await expect(store.lastRun("../x")).rejects.toThrow(LibraryError);
  });

  it("refuses a run for an entry that is gone", async () => {
    await expect(store.setLastRun(ID, run)).rejects.toThrow(LibraryError);
  });

  it("refuses what it could not read back", async () => {
    await expect(store.add({ ...entry, version: 3 } as unknown as Entry)).rejects.toThrow(LibraryError);
    await expect(store.add({ ...entry, description: "a".repeat(256 * 1024) })).rejects.toThrow(LibraryError);
    const id = await store.add(entry);
    await expect(store.setLastRun(id, { ...run, reads: { page: "a".repeat(256 * 1024) } })).rejects.toThrow(LibraryError);
    expect(await store.list()).toHaveLength(1);
  });

  it("holds at most 200 entries", async () => {
    await mkdir(library(), { recursive: true });
    const names = Array.from({ length: 200 }, (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}.json`);
    await Promise.all(names.map((name) => writeFile(library(name), JSON.stringify(entry))));
    await expect(store.add(entry)).rejects.toThrow(LibraryError);
    expect(await store.list()).toHaveLength(200);
  });

  it("lists the files it does not take with why", async () => {
    await mkdir(library(), { recursive: true });
    const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    await Promise.all(Array.from({ length: 201 }, (_, n) => writeFile(library(`${id(n)}.json`), JSON.stringify(entry))));
    await writeFile(library("sales report.json"), JSON.stringify(entry));
    await writeFile(library("notes.txt"), "");
    const items = await store.list();
    expect(items).toHaveLength(202);
    expect(items.filter((item) => "error" in item)).toEqual([
      { id: id(200), error: expect.any(String) as string },
      { id: "sales report", error: expect.any(String) as string },
    ]);
  });

  it("deletes an entry and its last run, even an unreadable one", async () => {
    const id = await store.add(entry);
    await store.setLastRun(id, run);
    await store.delete(id);
    await plant(`${ID}.json`, "garbage");
    await store.delete(ID);
    await store.delete(ID);
    expect(await store.list()).toEqual([]);
    expect(await readdir(library("runs"))).toEqual([]);
  });

  it.each(["../x", "a", ""])("refuses %j as an id", async (id) => {
    await expect(store.get(id)).rejects.toThrow(LibraryError);
    await expect(store.delete(id)).rejects.toThrow(LibraryError);
    await expect(store.setLastRun(id, run)).rejects.toThrow(LibraryError);
  });
});
