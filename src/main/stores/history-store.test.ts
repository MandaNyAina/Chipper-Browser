import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DUPLICATE_WINDOW_MS,
  HistoryStore,
  MAX_ENTRIES,
  MAX_TITLE_CHARS,
  cleanTitle,
  fold,
  recordableUrl,
} from "./history-store";

let dir: string;
let file: string;
let clock: number;
let errors: unknown[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-history-"));
  file = join(dir, "history.json");
  clock = 1_000_000;
  errors = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const isListed = (url: string): boolean => url.includes("ads.example");

async function open(content?: string): Promise<HistoryStore> {
  if (content !== undefined) {
    await writeFile(file, content);
  }
  const store = new HistoryStore(file, isListed, (error) => errors.push(error), () => clock);
  await store.load();
  return store;
}

describe("recordableUrl", () => {
  it("keeps http(s) pages and drops the fragment", () => {
    expect(recordableUrl("https://a.com/x#top", isListed)).toBe("https://a.com/x");
    expect(recordableUrl("http://a.com", isListed)).toBe("http://a.com/");
  });

  it.each([
    "chipper://history",
    "about:blank",
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "https://user:pw@a.com/",
    "https://ads.example/x",
    "not a url",
    `https://a.com/${"x".repeat(3000)}`,
  ])("%s is never recorded", (url) => {
    expect(recordableUrl(url, isListed)).toBeNull();
  });
});

describe("text helpers", () => {
  it("fold lowercases and removes accents", () => {
    expect(fold("Café ÉTÉ")).toBe("cafe ete");
  });

  it("cleanTitle makes one line of at most the cap", () => {
    expect(cleanTitle("a\n\tb   c")).toBe("a b c");
    expect(Array.from(cleanTitle("é".repeat(MAX_TITLE_CHARS + 50)))).toHaveLength(MAX_TITLE_CHARS);
  });
});

describe("recording", () => {
  it("records a visit and lists it", async () => {
    const store = await open();
    expect(store.visit("https://a.com/x#frag", "Page A")).toBe(true);
    expect(store.recent("")).toEqual([{ url: "https://a.com/x", title: "Page A", visits: 1, last: clock }]);
    expect(store.total).toBe(1);
  });

  it("refuses what may not be recorded", async () => {
    const store = await open();
    expect(store.visit("chipper://home", "Home")).toBe(false);
    expect(store.visit("https://ads.example/", "Ad")).toBe(false);
    expect(store.total).toBe(0);
  });

  it("a revisit within the window is not counted twice, a later one is", async () => {
    const store = await open();
    store.visit("https://a.com/", "A");
    clock += DUPLICATE_WINDOW_MS - 1;
    store.visit("https://a.com/", "A");
    expect(store.recent("")[0]?.visits).toBe(1);
    clock += DUPLICATE_WINDOW_MS + 1;
    store.visit("https://a.com/", "A");
    expect(store.recent("")[0]?.visits).toBe(2);
  });

  it("keeps the old title when a visit has none, and updates it with setTitle", async () => {
    const store = await open();
    store.visit("https://a.com/", "First");
    clock += DUPLICATE_WINDOW_MS + 1;
    store.visit("https://a.com/", "");
    expect(store.recent("")[0]?.title).toBe("First");
    store.setTitle("https://a.com/", "Second");
    expect(store.recent("")[0]?.title).toBe("Second");
  });

  it("drops the oldest pages beyond the cap", async () => {
    const store = await open();
    for (let i = 0; i < MAX_ENTRIES + 3; i += 1) {
      clock += 1;
      store.visit(`https://site${String(i)}.example/`, "");
    }
    expect(store.total).toBe(MAX_ENTRIES);
    expect(store.recent("site0.example")).toEqual([]);
  });
});

describe("searching", () => {
  it("every word must match the title or the address, accents ignored, newest first", async () => {
    const store = await open();
    store.visit("https://recettes.example/creme", "Crème brûlée");
    clock += 10;
    store.visit("https://recettes.example/tarte", "Tarte aux pommes");
    clock += 10;
    store.visit("https://autre.example/", "Autre");
    expect(store.recent("creme brulee").map((entry) => entry.title)).toEqual(["Crème brûlée"]);
    expect(store.recent("recettes").map((entry) => entry.title)).toEqual(["Tarte aux pommes", "Crème brûlée"]);
    expect(store.recent("recettes pommes")).toHaveLength(1);
    expect(store.recent("zzz")).toEqual([]);
  });

  it("honours the row limit", async () => {
    const store = await open();
    for (let i = 0; i < 5; i += 1) {
      clock += 1;
      store.visit(`https://s${String(i)}.example/`, "");
    }
    expect(store.recent("", 2)).toHaveLength(2);
  });
});

describe("forgetting", () => {
  it("delete forgets one page and clear forgets all", async () => {
    const store = await open();
    store.visit("https://a.com/", "A");
    store.visit("https://b.com/", "B");
    expect(store.delete("https://a.com/")).toBe(true);
    expect(store.delete("https://a.com/")).toBe(false);
    expect(store.total).toBe(1);
    store.clear();
    expect(store.total).toBe(0);
  });
});

describe("persistence", () => {
  it("what one store flushes, the next one reads", async () => {
    const first = await open();
    first.visit("https://a.com/x", "A");
    await first.flush();
    const second = await open();
    expect(second.recent("")).toEqual([{ url: "https://a.com/x", title: "A", visits: 1, last: clock }]);
  });

  it("a hand-edited file cannot smuggle in a page that may not be recorded", async () => {
    const store = await open(
      JSON.stringify({
        version: 1,
        entries: [
          { url: "https://ok.example/", title: "ok", visits: 2, last: 5 },
          { url: "javascript:alert(1)", title: "x", visits: 1, last: 6 },
          { url: "chipper://home", title: "y", visits: 1, last: 7 },
          { url: "https://ads.example/", title: "z", visits: 1, last: 8 },
        ],
      }),
    );
    expect(store.recent("").map((entry) => entry.url)).toEqual(["https://ok.example/"]);
  });

  it("a file that is not a history is backed up and the store starts empty", async () => {
    const store = await open("garbage");
    expect(store.total).toBe(0);
    expect(await readFile(`${file}.bak`, "utf8")).toBe("garbage");
    expect(store.visit("https://a.com/", "A")).toBe(true);
  });

  it("an unreadable file keeps the store unavailable: no recording, and the file is not overwritten", async () => {
    await writeFile(file, "x".repeat(17 * 1024 * 1024));
    const store = new HistoryStore(file, isListed, (error) => errors.push(error), () => clock);
    await store.load();
    expect(errors).toHaveLength(1);
    expect(store.visit("https://a.com/", "A")).toBe(false);
    expect(store.recent("")).toEqual([]);
    await store.flush();
    expect((await readFile(file, "utf8")).length).toBe(17 * 1024 * 1024);
  });

  it("a failed save is reported, not thrown", async () => {
    const store = await open();
    store.visit("https://a.com/", "A");
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, "not a directory");
    await store.flush();
    expect(errors).toHaveLength(1);
    await rm(dir, { force: true });
  });
});

describe("limits and saving", () => {
  const entriesFile = (count: number): string =>
    JSON.stringify({
      version: 1,
      entries: Array.from({ length: count }, (_, i) => ({ url: `https://a.com/${String(i)}`, title: "", visits: 1, last: i })),
    });

  it("a file over the cap loads as its newest entries only", async () => {
    const store = await open(entriesFile(MAX_ENTRIES + 100));
    expect(store.total).toBe(MAX_ENTRIES);
    expect(store.recent("", 1)[0]?.url).toBe(`https://a.com/${String(MAX_ENTRIES + 99)}`);
    expect(store.recent("a.com/0")).toEqual([]);
  });

  it("a visit over the cap drops the oldest page", async () => {
    const store = await open(entriesFile(MAX_ENTRIES));
    store.visit("https://new.example/", "N");
    expect(store.total).toBe(MAX_ENTRIES);
    expect(store.recent("a.com/0")).toEqual([]);
    expect(store.recent("new.example")).toHaveLength(1);
  });

  it("changes wait for the save delay, and a flush writes them at once", async () => {
    const store = await open();
    store.visit("https://a.com/", "A");
    store.setTitle("https://a.com/", "A2");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(readFile(file, "utf8")).rejects.toThrow();
    await store.flush();
    expect(await readFile(file, "utf8")).toContain("A2");
  });

  it("a file that is not valid UTF-8 keeps the store unavailable and is not rewritten", async () => {
    const bytes = Buffer.from([0x7b, 0xff, 0x7d]);
    await writeFile(file, bytes);
    const store = await open();
    expect(errors).toHaveLength(1);
    expect(store.visit("https://a.com/", "A")).toBe(false);
    await store.flush();
    expect(await readFile(file)).toEqual(bytes);
  });
});

describe("all", () => {
  it("lists nothing after the history is cleared, and nothing before it is read", async () => {
    const store = new HistoryStore(join(await mkdtemp(join(tmpdir(), "chipper-all-")), "history.json"), () => false, () => undefined);
    expect(store.all()).toEqual([]);
    await store.load();
    store.visit("https://a.test/", "A");
    expect(store.all().map(({ url }) => url)).toEqual(["https://a.test/"]);
    store.clear();
    expect(store.all()).toEqual([]);
    await store.flush();
  });
});
