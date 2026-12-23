import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BookmarkError, BookmarkStore, MAX_BOOKMARK_URL_BYTES, pageKey } from "./bookmark-store";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-bookmarks-"));
  file = join(dir, "bookmarks.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function open(content?: string): Promise<BookmarkStore> {
  if (content !== undefined) {
    await writeFile(file, content);
  }
  const store = new BookmarkStore(file);
  await store.load();
  return store;
}

describe("pageKey", () => {
  it("ignores the fragment and trailing slashes", () => {
    expect(pageKey("https://a.com/x/#top")).toBe(pageKey("https://a.com/x"));
    expect(pageKey("https://a.com/")).toBe(pageKey("https://a.com"));
    expect(pageKey("https://a.com/x")).not.toBe(pageKey("https://a.com/y"));
  });

  it("keeps the trimmed text of something that is not a URL", () => {
    expect(pageKey("  not a url/ ")).toBe("not a url");
  });
});

describe("toggle and remove", () => {
  it("adds a page, then removes it on the second toggle", async () => {
    const store = await open();
    expect(await store.toggle("Example", "https://example.com/a")).toBe(true);
    expect(store.contains("https://example.com/a#section")).toBe(true);
    expect(store.list()).toEqual([{ title: "Example", url: "https://example.com/a" }]);
    expect(await store.toggle("Example", "https://example.com/a/")).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it("falls back to the URL for an empty title and flattens a messy one", async () => {
    const store = await open();
    await store.toggle("  \n ", "https://a.com/");
    await store.toggle("Two\n lines\t here", "https://b.com/");
    expect(store.list().map((bookmark) => bookmark.title)).toEqual(["https://a.com/", "Two lines here"]);
  });

  it("only web pages can be bookmarked", async () => {
    const store = await open();
    await expect(store.toggle("x", "chipper://history")).rejects.toBeInstanceOf(BookmarkError);
    await expect(store.toggle("x", "javascript:alert(1)")).rejects.toBeInstanceOf(BookmarkError);
  });

  it("remove reports whether the page was bookmarked", async () => {
    const store = await open();
    await store.toggle("A", "https://a.com/");
    expect(await store.remove("https://a.com")).toBe(true);
    expect(await store.remove("https://a.com")).toBe(false);
  });
});

describe("persistence", () => {
  it("what one store saves, the next one reads", async () => {
    const first = await open();
    await first.toggle("A", "https://a.com/");
    const second = await open();
    expect(second.list()).toEqual([{ title: "A", url: "https://a.com/" }]);
  });

  it("a file that is not a bookmark list is backed up, never overwritten", async () => {
    const store = await open("this is not json");
    expect(store.list()).toEqual([]);
    expect(await readFile(`${file}.bak`, "utf8")).toBe("this is not json");
    await store.toggle("A", "https://a.com/");
    expect(await readFile(`${file}.bak`, "utf8")).toBe("this is not json");
  });

  it("an existing backup is never replaced by a newer one", async () => {
    await writeFile(`${file}.bak`, "older backup");
    await open("{ broken");
    expect(await readFile(`${file}.bak`, "utf8")).toBe("older backup");
    expect(await readFile(`${file}.bak.1`, "utf8")).toBe("{ broken");
  });

  it("entries with a non-web URL are dropped when loading", async () => {
    const store = await open(
      JSON.stringify([
        { title: "ok", url: "https://ok.example/" },
        { title: "bad", url: "javascript:alert(1)" },
      ]),
    );
    expect(store.list()).toEqual([{ title: "ok", url: "https://ok.example/" }]);
  });

  it("a failed write rolls the list back", async () => {
    const store = await open();
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, "not a directory");
    await expect(store.toggle("A", "https://a.com/")).rejects.toBeInstanceOf(BookmarkError);
    expect(store.list()).toEqual([]);
    await rm(dir, { force: true });
  });

  it("leaves no temporary file behind after a successful write", async () => {
    const store = await open();
    await store.toggle("A", "https://a.com/");
    expect(await readdir(dir)).toEqual(["bookmarks.json"]);
  });
});

describe("change notifications", () => {
  it("fire after a change", async () => {
    const store = await open();
    let calls = 0;
    store.onChange(() => {
      calls += 1;
    });
    await store.toggle("A", "https://a.com/");
    expect(calls).toBe(1);
  });
});

describe("a file that cannot be read", () => {
  it("locks the store, refuses edits and leaves the file alone", async () => {
    const bytes = Buffer.from([0x5b, 0xff, 0xfe, 0x5d]);
    await writeFile(file, bytes);
    const store = await open();
    expect(store.lockedReason).not.toBeNull();
    expect(store.list()).toEqual([]);
    await expect(store.toggle("A", "https://a.com/")).rejects.toBeInstanceOf(BookmarkError);
    expect(await readFile(file)).toEqual(bytes);
    expect(await readdir(dir)).toEqual(["bookmarks.json"]);
  });

  it("locks the store when the path is not a readable file", async () => {
    await mkdir(file);
    const store = await open();
    expect(store.lockedReason).not.toBeNull();
    expect(store.lockedCause).toBeInstanceOf(Error);
    await expect(store.remove("https://a.com/")).rejects.toBeInstanceOf(BookmarkError);
  });

  it("a valid file leaves the store unlocked", async () => {
    const store = await open("[]");
    expect(store.lockedReason).toBeNull();
  });
});

describe("entries dropped on load", () => {
  it("are kept in a backup copy before anything is written", async () => {
    const original = JSON.stringify([
      { title: "ok", url: "https://ok.example/" },
      { title: "long", url: `https://x.example/${"a".repeat(MAX_BOOKMARK_URL_BYTES)}` },
    ]);
    const store = await open(original);
    expect(store.list()).toHaveLength(1);
    expect(await readFile(`${file}.bak`, "utf8")).toBe(original);
    await store.toggle("B", "https://b.com/");
    expect(await readFile(`${file}.bak`, "utf8")).toBe(original);
  });

  it("make no backup when nothing was dropped", async () => {
    await open(JSON.stringify([{ title: "ok", url: "https://ok.example/" }]));
    expect(await readdir(dir)).toEqual(["bookmarks.json"]);
  });
});

describe("contains", () => {
  it("answers from the index, also after an edit and a reload", async () => {
    const store = await open();
    await store.toggle("A", "https://a.com/x");
    expect(store.contains("https://a.com/x/#frag")).toBe(true);
    expect(store.contains("https://a.com/y")).toBe(false);
    await store.remove("https://a.com/x");
    expect(store.contains("https://a.com/x")).toBe(false);
    await store.toggle("A", "https://a.com/x");
    expect((await open()).contains("https://a.com/x")).toBe(true);
  });
});
