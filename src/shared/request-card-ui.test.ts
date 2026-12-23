import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ui = join(__dirname, "../../ui");
const read = (file: string): string => readFileSync(join(ui, file), "utf8");

/** As much of an element as the card uses. */
class FakeNode {
  className = "";
  textContent = "";
  readonly children: FakeNode[] = [];
  constructor(readonly tag: string) {}
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}

interface Shown {
  readonly method: string;
  readonly address: string;
  readonly operation: string | null;
  readonly fields: readonly { at: string; label: string; value: string; isRef: boolean }[];
}
let partsOf: (request: Shown) => FakeNode[];
beforeEach(async () => {
  vi.stubGlobal("document", { createElement: (tag: string) => new FakeNode(tag) });
  ({ requestParts: partsOf } = (await import(join(ui, "js/request-card.js"))) as { requestParts: typeof partsOf });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("shows every field whole, as text, and tells a reference from a value", () => {
  const long = "<b>x</b>".repeat(5000);
  const nodes = partsOf({
    method: "POST", address: "https://a.example/", operation: "mutation Rename",
    fields: [{ at: "/headers/x-t", label: "x-t", value: "from the page: meta csrf", isRef: true }, { at: "/body/note", label: "note", value: long, isRef: false }],
  }).flatMap((one) => one.all());
  const texts = nodes.map(({ textContent }) => textContent);
  expect(texts).toEqual(expect.arrayContaining(["mutation Rename", "x-t", "note", "from the page: meta csrf", long].map((text) => expect.stringContaining(text) as string)));
  const classOf = (text: string): string | undefined => nodes.find(({ textContent }) => textContent === text)?.className;
  expect(classOf("from the page: meta csrf")).toContain("ref");
  expect(classOf(long)).not.toContain("ref");
});

it("shows nothing for a request without parts", () => {
  expect(partsOf({ method: "GET", address: "https://a.example/", operation: null, fields: [] })).toEqual([]);
});

it("the card is in the panel, in what scrolls, and starts at its top", () => {
  expect(read("js/agent.js")).toContain("requestParts(approval.request)");
  expect(read("js/agent.js")).toContain('$("dock").scrollTop = 0');
  expect(read("agent.html")).toContain('<div id="dock" class="dock">');
  const css = read("css/agent.css");
  expect(/\.dock \{[^}]*overflow-y: auto/u.test(css)).toBe(true);
  // A part that scrolls by itself, or is cut, could be agreed to without being seen.
  expect(/\.request[^{]*\{[^}]*(?:max-height|overflow:|overflow-y|text-overflow|line-clamp)/u.test(css)).toBe(false);
});
