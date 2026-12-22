import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

/** Just enough of a DOM to see what the renderer builds. */
class Fake {
  readonly children: (Fake | string)[] = [];
  readonly attributes: Record<string, string> = {};
  constructor(readonly tag: string) {}
  append(...nodes: (Fake | string)[]): void {
    this.children.push(...nodes);
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  get textContent(): string {
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }
  set textContent(text: string) {
    this.children.splice(0, this.children.length, text);
  }
  set className(value: string) {
    this.attributes.class = value;
  }
  set href(value: string) {
    this.attributes.href = value;
  }
  all(tag: string): Fake[] {
    return this.children.flatMap((child) => (typeof child === "string" ? [] : [...(child.tag === tag ? [child] : []), ...child.all(tag)]));
  }
}
const fakeDocument = {
  createDocumentFragment: () => new Fake("#fragment"),
  createElement: (tag: string) => new Fake(tag),
};

const path = "../../ui/js/markdown.js";
let renderMarkdown: (document: unknown, text: string) => Fake;
beforeAll(async () => {
  ({ renderMarkdown } = (await import(path)) as { renderMarkdown: typeof renderMarkdown });
});
const render = (text: string): Fake => renderMarkdown(fakeDocument, text);

describe("renderMarkdown", () => {
  it("markdown keeps a script tag as text", () => {
    const out = render('<script>alert(1)</script> and <img src=x onerror="a()">');
    expect(out.all("script")).toEqual([]);
    expect(out.all("img")).toEqual([]);
    expect(out.textContent).toBe('<script>alert(1)</script> and <img src=x onerror="a()">');
  });

  it("a javascript: link is not a link", () => {
    for (const url of ["javascript:alert", "data:text/html,x", "file:///etc/passwd", "chipper://settings/", "/relative", "https://me@evil.example/", "https://a:b@evil.example/"]) {
      const out = render(`[click](${url})`);
      expect(out.all("a"), url).toEqual([]);
      expect(out.textContent, url).toBe(`[click](${url})`);
    }
  });

  it("an http link is shown with its address", () => {
    const out = render("see [the shop](https://example.com/a?b=1).");
    expect(out.all("a").map((a) => a.attributes.href)).toEqual(["https://example.com/a?b=1"]);
    expect(out.textContent).toBe("see the shop (https://example.com/a?b=1).");
  });

  it("an address that is its own text is written once", () => {
    expect(render("[https://a.example/](https://a.example/)").textContent).toBe("https://a.example/");
  });

  it("renders headings, lists, bold, code and tables", () => {
    const out = render(
      ["# Title", "", "- one **bold**", "- two `<b>`", "", "1. first", "", "```", "**raw**", "```", "", "| a | b |", "|---|---|", "| 1 | 2 |"].join("\n"),
    );
    expect(out.all("h3").map((h) => h.textContent)).toEqual(["Title"]);
    expect(out.all("ul")[0]?.all("li").map((li) => li.textContent)).toEqual(["one bold", "two <b>"]);
    expect(out.all("ol")[0]?.all("li")).toHaveLength(1);
    expect(out.all("strong").map((s) => s.textContent)).toEqual(["bold"]);
    expect(out.all("pre")[0]?.textContent).toBe("**raw**");
    expect(out.all("th").map((c) => c.textContent)).toEqual(["a", "b"]);
    expect(out.all("td").map((c) => c.textContent)).toEqual(["1", "2"]);
  });

  it("stays fast on text made to make it slow", () => {
    const started = Date.now();
    render("[".repeat(100_000) + "**".repeat(50_000) + "`".repeat(1));
    render("[a](".repeat(30_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("ui/js", () => {
  it("no innerHTML in ui/js", () => {
    const dir = join(__dirname, "..", "..", "ui", "js");
    for (const name of readdirSync(dir)) {
      const source = readFileSync(join(dir, name), "utf8");
      expect(source, name).not.toMatch(/\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write|\beval\(|new Function/u);
    }
  });
});
