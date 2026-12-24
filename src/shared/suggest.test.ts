import { describe, expect, it } from "vitest";
import { inlineCompletion, type KnownLinks, placement, suggest, SuggestList } from "./suggest";

const NOW = Date.UTC(2026, 0, 31);
const DAY = 86_400_000;

const visit = (url: string, title = "", visits = 1, daysAgo = 0) => ({ url, title, visits, last: NOW - daysAgo * DAY });
const urls = (query: string, links: Partial<KnownLinks>): string[] =>
  suggest(query, { history: [], bookmarks: [], ...links }, NOW).map(({ url }) => url);

describe("suggest", () => {
  it("gives nothing for nothing typed", () => {
    expect(urls("  ", { history: [visit("https://a.test/")] })).toEqual([]);
    expect(urls("https://", { history: [visit("https://a.test/")] })).toEqual([]);
  });

  it("finds pages by address or title, whatever the case and accents", () => {
    const history = [visit("https://a.test/x", "École de musique"), visit("https://ecole.test/"), visit("https://b.test/", "Autre")];
    expect(urls("ECOLE", { history })).toEqual(["https://ecole.test/", "https://a.test/x"]);
  });

  it("wants every word, and reads past a typed scheme and www", () => {
    const history = [visit("https://www.shop.test/orders", "My orders"), visit("https://www.shop.test/cart")];
    expect(urls("shop orders", { history })).toEqual(["https://www.shop.test/orders"]);
    expect(urls("https://www.shop", { history })).toHaveLength(2);
  });

  it("ranks the kind of match before how often and how lately a page was seen", () => {
    const history = [visit("https://z.test/news", "", 500), visit("https://news.test/", "", 1, 200)];
    expect(urls("news", { history })).toEqual(["https://news.test/", "https://z.test/news"]);
  });

  it("orders the same kind of match by visits and age", () => {
    const history = [visit("https://a1.test/", "", 2), visit("https://a2.test/", "", 20), visit("https://a3.test/", "", 20, 100)];
    expect(urls("a", { history })).toEqual(["https://a2.test/", "https://a1.test/", "https://a3.test/"]);
  });

  it("suggests bookmarks never visited, and ranks a bookmarked page above its equal", () => {
    const history = [visit("https://p1.test/"), visit("https://p2.test/")];
    const bookmarks = [{ url: "https://p2.test", title: "Two" }, { url: "https://p3.test/a", title: "Three" }];
    expect(suggest("p", { history, bookmarks }, NOW)).toEqual([
      { url: "https://p2.test/", title: "Two" },
      { url: "https://p1.test/", title: "" },
      { url: "https://p3.test/a", title: "Three" },
    ]);
  });

  it("shows one page once, whether http, https or www, and at most six", () => {
    const history = [visit("http://a.test/"), visit("https://www.a.test/"), ...Array.from({ length: 9 }, (_, i) => visit(`https://a.test/${String(i)}`))];
    const found = urls("a.test", { history });
    expect(found).toHaveLength(6);
    expect(found.filter((url) => new URL(url).pathname === "/")).toHaveLength(1);
  });

  it("leaves out what the blocklist lists, and what is no web page", () => {
    const history = [visit("https://bad.test/")];
    const bookmarks = [{ url: "javascript:alert(1)", title: "bad" }, { url: "https://bad.test/b", title: "bad" }, { url: "https://u:p@bad.example/", title: "bad" }];
    expect(suggest("bad", { history, bookmarks }, NOW, (url) => url.includes("bad.test"))).toEqual([]);
  });

  it("drops characters that reorder or hide a title", () => {
    const history = [visit("https://a.test/", "safe\u202egnp.exe\u200b")];
    expect(suggest("a.test", { history, bookmarks: [] }, NOW)[0]?.title).toBe("safegnp.exe");
  });
});

describe("inlineCompletion", () => {
  const top = [{ url: "https://www.example.com/path?q=1", title: "" }];

  it("completes the host, or the whole address once a path is typed", () => {
    expect(inlineCompletion("exa", top)).toBe("example.com");
    expect(inlineCompletion("Example.com/pa", top)).toBe("example.com/path?q=1");
  });

  it("completes nothing that would not line up with what is typed", () => {
    for (const typed of ["", "ample", "exa mple", "https://exa", "www.exa", "example.com", "éxa"]) {
      expect(inlineCompletion(typed, top)).toBeNull();
    }
    expect(inlineCompletion("exa", [])).toBeNull();
  });
});

describe("placement", () => {
  it("puts the list under the field, one row's height per row", () => {
    expect(placement({ x: 100, bottom: 70, width: 600 }, 3, 1280)).toEqual({ x: 100, y: 76, width: 600, height: 156 });
    expect(placement({ x: 100, bottom: 70, width: 600 }, 0, 1280)).toBeNull();
  });

  it("stays inside the window", () => {
    expect(placement({ x: 10, bottom: 60, width: 100 }, 1, 1280)?.width).toBe(320);
    expect(placement({ x: 1000, bottom: 60, width: 600 }, 1, 1280)?.width).toBe(272);
    expect(placement({ x: 100_000, bottom: 60, width: 600 }, 1, 800)).toMatchObject({ x: 800, width: 1 });
  });
});

describe("SuggestList", () => {
  const rows = [{ url: "https://p0.test/", title: "" }, { url: "https://p1.test/", title: "" }];

  it("selects only rows it shows", () => {
    const list = new SuggestList();
    expect(list.select(0)).toBe(false);
    list.show(rows);
    expect(list.select(1)).toBe(true);
    expect(list.select(2)).toBe(false);
    expect(list.selected).toBe(1);
  });

  it("gives the address of a row once", () => {
    const list = new SuggestList();
    list.show(rows);
    expect(list.pick(5, 0)).toBeNull();
    expect(list.pick(1, 0)).toBe("https://p1.test/");
    expect(list.pick(1, 0)).toBeNull();
  });

  it("still takes a press that crossed the field's blur, not a later one", () => {
    const list = new SuggestList();
    list.show(rows);
    list.hide(1000);
    expect(list.pick(0, 1500)).toBe("https://p0.test/");
    list.show(rows);
    list.hide(1000);
    expect(list.pick(0, 1700)).toBeNull();
  });

  it("forgets its rows when told to", () => {
    const list = new SuggestList();
    list.show(rows);
    list.clear();
    expect(list.pick(0, 0)).toBeNull();
  });
});
