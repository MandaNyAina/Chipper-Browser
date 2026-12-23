import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlocklistError, BlocklistStore } from "./blocklist-store";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-blocklist-"));
  file = join(dir, "blocklist.txt");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function open(content?: string): Promise<BlocklistStore> {
  if (content !== undefined) {
    await writeFile(file, content);
  }
  const store = new BlocklistStore(file);
  await store.load();
  return store;
}

describe("loading", () => {
  it("a missing file is an empty, editable list", async () => {
    const store = await open();
    expect(store.list()).toEqual([]);
    expect(store.lockedReason).toBeNull();
  });

  it("reads patterns, disabled entries and comments, in any line ending", async () => {
    const store = await open("# my list\r\nevil.com\r\n#off ads.example\n\nhttps://www.Tracker.test/p/\n");
    expect(store.list()).toEqual([
      { pattern: "evil.com", enabled: true },
      { pattern: "ads.example", enabled: false },
      { pattern: "tracker.test/p", enabled: true },
    ]);
    expect(store.patterns()).toEqual(["evil.com", "tracker.test/p"]);
  });

  it("a pattern listed twice stays enabled if any line is", async () => {
    const store = await open("#off evil.com\nevil.com\n");
    expect(store.list()).toEqual([{ pattern: "evil.com", enabled: true }]);
  });

  it("an unreadable file locks the store and edits are refused", async () => {
    await mkdir(file); // a directory where the file should be
    const store = new BlocklistStore(file);
    await store.load();
    expect(store.lockedReason).not.toBeNull();
    expect(store.list()).toEqual([]);
    await expect(store.add("evil.com")).rejects.toBeInstanceOf(BlocklistError);
  });
});

describe("matching", () => {
  it("blocks listed hosts, not disabled ones", async () => {
    const store = await open("evil.com\n#off fine.example\n");
    expect(store.isBlocked(new URL("https://cdn.evil.com/x"))).toBe(true);
    expect(store.isBlocked(new URL("https://fine.example/"))).toBe(false);
  });
});

describe("editing", () => {
  it("adds a normalized pattern and writes it to the file", async () => {
    const store = await open("# keep me\n");
    await store.add("https://www.Evil.com/path/?q=1");
    expect(store.list()).toEqual([{ pattern: "evil.com/path", enabled: true }]);
    expect(await readFile(file, "utf8")).toBe("# keep me\nevil.com/path\n");
  });

  it("refuses an unusable pattern without touching the file", async () => {
    const store = await open("a.com\n");
    await expect(store.add("ftp://nope")).rejects.toBeInstanceOf(BlocklistError);
    expect(await readFile(file, "utf8")).toBe("a.com\n");
  });

  it("adding a disabled pattern re-enables it in place", async () => {
    const store = await open("a.com\n#off b.com\nc.com\n");
    await store.add("b.com");
    expect(await readFile(file, "utf8")).toBe("a.com\nb.com\nc.com\n");
  });

  it("disables and removes patterns, keeping comments", async () => {
    const store = await open("# top\na.com\nb.com\n");
    await store.setEnabled("a.com", false);
    expect(await readFile(file, "utf8")).toBe("# top\n#off a.com\nb.com\n");
    await store.remove("b.com");
    expect(await readFile(file, "utf8")).toBe("# top\n#off a.com\n");
  });

  it("a second store sees what the first one saved", async () => {
    const first = await open();
    await first.add("evil.com");
    const second = await open();
    expect(second.patterns()).toEqual(["evil.com"]);
  });

  it("notifies listeners after a change, and not after unsubscribing", async () => {
    const store = await open();
    let calls = 0;
    const stop = store.onChange(() => {
      calls += 1;
    });
    await store.add("a.com");
    stop();
    await store.add("b.com");
    expect(calls).toBe(1);
  });

  it("concurrent edits are applied one after the other, none lost", async () => {
    const store = await open();
    await Promise.all(["a.com", "b.com", "c.com", "d.com"].map((pattern) => store.add(pattern)));
    expect(store.patterns().sort()).toEqual(["a.com", "b.com", "c.com", "d.com"]);
    expect((await readFile(file, "utf8")).trim().split("\n").sort()).toEqual(["a.com", "b.com", "c.com", "d.com"]);
  });

  it("a failed write refuses the edit and changes nothing", async () => {
    const store = await open("a.com\n");
    // The file's directory is replaced by a plain file: the atomic write cannot create its temp file.
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, "not a directory");
    await expect(store.add("b.com")).rejects.toBeInstanceOf(BlocklistError);
    expect(store.patterns()).toEqual(["a.com"]);
    await rm(dir, { force: true });
  });
});

describe("a file that cannot be read", () => {
  it("is not decoded lossily: invalid UTF-8 locks the store and the file stays as it was", async () => {
    const bytes = Buffer.concat([Buffer.from("evil.com\n"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]);
    await writeFile(file, bytes);
    const store = new BlocklistStore(file, 60_000);
    await store.load();
    expect(store.lockedReason).not.toBeNull();
    await expect(store.add("other.com")).rejects.toBeInstanceOf(BlocklistError);
    expect(await readFile(file)).toEqual(bytes);
    store.dispose();
  });

  it("is read again in the background and unlocks once it is readable", async () => {
    await mkdir(file);
    const store = new BlocklistStore(file, 10);
    await store.load();
    expect(store.lockedReason).not.toBeNull();
    await rm(file, { recursive: true });
    await writeFile(file, "evil.com\n");
    await vi.waitFor(() => {
      expect(store.lockedReason).toBeNull();
    });
    expect(store.isBlocked(new URL("https://evil.com/"))).toBe(true);
    store.dispose();
  });
});
