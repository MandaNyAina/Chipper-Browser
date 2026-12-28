import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ui = join(__dirname, "../../ui");
const read = (file: string): string => readFileSync(join(ui, file), "utf8");

/** As much of an element as the card uses. */
class FakeNode {
  className = "";
  textContent = "";
  type = "";
  checked = false;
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
  readonly fields: readonly { at: string; label: string; value: string; isRef: boolean; canVary?: boolean; isInAddress?: boolean }[];
}
let partsOf: (request: Shown, ticks?: { at: string; box: FakeNode }[] | null) => FakeNode[];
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

it("offers a box, not ticked, for each field that may change, and only when Always is offered", () => {
  const request: Shown = {
    method: "POST", address: "https://a.example/?q=1", operation: null,
    fields: [
      { at: "/headers/x-a", label: "x-a", value: "1", isRef: false, canVary: false, isInAddress: false },
      { at: "/query/0", label: "q", value: "1", isRef: false, canVary: true, isInAddress: true },
      { at: "/body/note", label: "note", value: "a", isRef: false, canVary: true, isInAddress: false },
    ],
  };
  const ticks: { at: string; box: FakeNode }[] = [];
  const nodes = partsOf(request, ticks).flatMap((one) => one.all());
  expect(ticks.map(({ at, box }) => [at, box.type, box.checked])).toEqual([["/query/0", "checkbox", false], ["/body/note", "checkbox", false]]);
  expect(nodes.filter(({ tag }) => tag === "input")).toHaveLength(2);
  const without = partsOf(request, null).flatMap((one) => one.all());
  expect(without.filter(({ tag }) => tag === "input")).toEqual([]);
  expect(without.map(({ textContent }) => textContent)).not.toContain("q"); // The address tells it.
});

it("the panel sends the ticked fields with Always, and says what it covers", () => {
  const script = read("js/agent.js");
  expect(script).toContain("approval.covers");
  expect(script).toContain('choice === "always" ? ticks.filter(({ box }) => box.checked).map(({ at }) => at) : []');
  expect(read("js/settings.js")).toContain("rule.request");
  // Settings tell what was asked, in the words of the card.
  expect(read("js/settings.js")).toContain("REASONS[rule.reason]");
  expect(script).toContain('from "./reasons.js"');
});

it("shows nothing for a request without parts", () => {
  expect(partsOf({ method: "GET", address: "https://a.example/", operation: null, fields: [] })).toEqual([]);
});

it("the card is in the panel, in what scrolls, and starts at its top", () => {
  expect(read("js/agent.js")).toContain("requestParts(approval.request, ");
  expect(read("js/agent.js")).toContain('$("dock").scrollTop = 0');
  expect(read("agent.html")).toContain('<div id="dock" class="dock">');
  const css = read("../styles/pages/agent.css");
  expect(/\.dock \{[^}]*overflow-y: auto/u.test(css)).toBe(true);
  // A part that scrolls by itself, or is cut, could be agreed to without being seen.
  expect(/\.request[^{]*\{[^}]*(?:max-height|overflow:|overflow-y|text-overflow|line-clamp)/u.test(css)).toBe(false);
});
