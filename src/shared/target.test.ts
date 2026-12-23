import { describe, expect, it } from "vitest";
import type { AxNode } from "./ax-snapshot";
import { fill, type Target } from "./library";
import { matches, targetOf } from "./target";

const SITE = "https://shop.example";

interface Tree {
  readonly role: string;
  readonly name?: string;
  readonly more?: Partial<AxNode>;
  readonly children?: readonly Tree[];
}

const el = (role: string, name = "", children: readonly Tree[] = [], more: Partial<AxNode> = {}): Tree => ({ role, name, children, more });
const text = (value: string): Tree => el("StaticText", value);

/** The node list of one frame, as the driver gives it. */
function page(children: readonly Tree[], origin = SITE): AxNode[] {
  const nodes: AxNode[] = [];
  const add = (tree: Tree, parentId?: string): string => {
    const nodeId = `${origin}/${String(nodes.length)}`;
    const at = nodes.push({ nodeId }) - 1;
    const childIds = (tree.children ?? []).map((child) => add(child, nodeId));
    nodes[at] = { nodeId, role: { value: tree.role }, name: { value: tree.name }, childIds, origin, backendDOMNodeId: at, ...(parentId === undefined ? {} : { parentId }), ...tree.more };
    return nodeId;
  };
  add(el("RootWebArea", "Page", children));
  return nodes;
}

function named(nodes: readonly AxNode[], name: string, index = 0): AxNode {
  const found = nodes.filter((node) => node.name?.value === name && node.role?.value !== "StaticText")[index];
  if (found === undefined) {
    throw new Error(`no ${name}`);
  }
  return found;
}

function described(nodes: readonly AxNode[], node: AxNode): Target {
  const target = targetOf(nodes, node);
  if (target === null) {
    throw new Error("not described");
  }
  return target;
}

/** The target as a replay gets it. */
function replayed(target: Target): Target {
  const step = fill({ do: "click", target }, {});
  if (step.do !== "click") {
    throw new Error("another step");
  }
  return step.target;
}

const row = (cells: readonly Tree[], button = "Delete"): Tree => el("row", "", [...cells.map((cell) => el("cell", "", [cell])), el("cell", "", [el("button", button, [text(button)])])]);

describe("targetOf and matches", () => {
  it("describe an element by its role, name, zones and frame, and find it again", () => {
    const nodes = page([el("heading", "Orders"), el("dialog", "Refund", [el("form", "Amount", [el("region", "", [el("button", "Send")])])])]);
    const target = targetOf(nodes, named(nodes, "Send"));
    expect(target).toEqual({ role: "button", name: "Send", within: ["Refund", "Amount", "Orders"], frame: SITE });
    expect(matches(nodes, described(nodes, named(nodes, "Send")))).toEqual([named(nodes, "Send")]);
  });

  it("take the nearest heading before the element, never one after it", () => {
    const nodes = page([el("heading", "First"), el("none", "", [el("heading", "Second")], { ignored: true }), el("button", "Go"), el("heading", "Third")]);
    expect(described(nodes, named(nodes, "Go")).within).toEqual(["Second"]);
  });

  it("a repeated button needs its row", () => {
    const nodes = page([el("table", "", [row([text("Order 1")]), row([text("Order 12")])])]);
    const target = described(nodes, named(nodes, "Delete", 1));
    expect(target.row).toBe("Order 12 Delete");
    expect(matches(nodes, target)).toEqual([named(nodes, "Delete", 1)]);
    expect(matches(nodes, { ...target, row: "Order 1 Delete" })).toEqual([named(nodes, "Delete", 0)]);
  });

  it("a row that is gone is not taken for one that contains its text", () => {
    const before = page([el("list", "", [el("listitem", "", [text("Smith"), el("button", "Delete", [text("Delete")])]), el("listitem", "", [text("Bob"), el("button", "Delete", [text("Delete")])])])]);
    const target = described(before, named(before, "Delete"));
    const after = page([el("list", "", [el("listitem", "", [text("John Smith"), el("button", "Delete", [text("Delete")])]), el("listitem", "", [text("Bob"), el("button", "Delete", [text("Delete")])])])]);
    expect(matches(after, target)).toEqual([]);
  });

  it("the row is told even when it is the only one: another single row is not it", () => {
    const one = page([row([text("Order 1"), text("Paid")])]);
    const target = described(one, named(one, "Delete"));
    expect(target.row).toBe("Order 1 Paid Delete");
    expect(matches(page([row([text("Order 2"), text("Paid")])]), target)).toEqual([]);
  });

  it("a cell that tells the rows apart stands for its row, whatever changes beside it", () => {
    const orders = (...cells: readonly (readonly string[])[]): AxNode[] => page([el("table", "", cells.map((one) => row(one.map(text))))]);
    const nodes = orders(["Order 1001", "9 €", "Paid", "2 days ago", "3"], ["Order 1002", "8 €", "New", "1 day ago", "4"], ["Order 1003", "7 €", "New", "5 days ago", "5"]);
    const target = described(nodes, named(nodes, "Delete"));
    // "Paid" is alone in its row, but its column repeats: tomorrow it may be in another one.
    expect(target.row).toBe("Order 1001");
    const later = orders(["Order 1003", "9 €", "Paid", "2 days ago", "3"], ["Order 1001", "12 €", "Sent", "3 days ago", "1"]);
    expect(matches(later, target)).toEqual([named(later, "Delete", 1)]);
    expect(matches(orders(["Order 10012", "9 €", "Paid", "2 days ago", "3"]), target)).toEqual([]);
    expect(matches(orders(["See Order 1001", "9 €", "Paid", "2 days ago", "3"]), target)).toEqual([]);
  });

  it("two rows are too few to tell which cell names them", () => {
    const nodes = page([row([text("Order 1001"), text("Paid")]), row([text("Order 1002"), text("New")])]);
    expect(described(nodes, named(nodes, "Delete")).row).toBe("Order 1001 Paid Delete");
  });

  it("the shortest cell wins, and amounts, dates and small numbers never do", () => {
    const nodes = page(["1", "2", "3"].map((n) => row([text(`Customer number ${n}`), text(`#100${n}`), text(`${n},00 €`), text(`2026-01-0${n}`), text(n)])));
    expect(described(nodes, named(nodes, "Delete")).row).toBe("#1001");
    const plain = page(["1", "2", "3"].map((n) => row([text(`${n}.50 USD`), text(`Jan ${n}, 2026`)])));
    expect(described(plain, named(plain, "Delete")).row).toBe("1.50 USD Jan 1, 2026 Delete");
  });

  it("a text block stands for its list item, but a part of a line does not", () => {
    const button = el("button", "Delete", [text("Delete")]);
    const blocks = page(["Ann", "Bob", "Cid"].map((name) => el("listitem", "", [el("paragraph", "", [text(name), el("strong", "", [text("Smith")])]), el("paragraph", "", [text("since 2020")]), button])));
    const target = described(blocks, named(blocks, "Delete"));
    expect(target.row).toBe("Ann Smith");
    const line = page([el("listitem", "", [text("Mary"), el("generic", "", [text("Ann Smith")]), button])]);
    expect(matches(line, target)).toEqual([]);
  });

  it("several matches when the row does not help", () => {
    const twins = page([row([text("Same")]), row([text("Same")])]);
    expect(matches(twins, described(twins, named(twins, "Delete")))).toHaveLength(2);
    const bare = page([el("button", "Delete"), el("button", "Delete")]);
    expect(matches(bare, described(bare, named(bare, "Delete")))).toHaveLength(2);
  });

  it("braces in a row come back as they were", () => {
    const nodes = page([row([text("Hi {name}")]), row([text("Hi {{x}}")])]);
    const target = described(nodes, named(nodes, "Delete"));
    expect(target.row).toBe("Hi {{name}} Delete");
    expect(matches(nodes, replayed(target))).toEqual([named(nodes, "Delete")]);
  });

  it("a row says nothing of what its fields hold", () => {
    const field = (value: string): Tree => el("textbox", "Note", [text(value)]);
    const nodes = page([row([text("A"), field("typed")]), row([text("B"), field("typed")])]);
    expect(described(nodes, named(nodes, "Delete")).row).toBe("A Delete");
  });

  it("a renamed button gives none, whatever stays around it", () => {
    const before = page([el("button", "Save")]);
    const target = described(before, named(before, "Save"));
    for (const name of ["Save all", "save", "Delete", ""]) {
      expect(matches(page([el("button", name)]), target)).toEqual([]);
    }
    expect(matches(page([el("link", "Save")]), target)).toEqual([]);
    expect(matches(page([el("button", "Save", [], { ignored: true })]), target)).toEqual([]);
  });

  it("two forms are told apart by their names", () => {
    const nodes = page([el("form", "Billing", [el("button", "Save")]), el("form", "Shipping", [el("button", "Save")])]);
    const target = described(nodes, named(nodes, "Save", 1));
    expect(target).toEqual({ role: "button", name: "Save", within: ["Shipping"], frame: SITE });
    expect(matches(nodes, target)).toEqual([named(nodes, "Save", 1)]);
  });

  it("the same element in a frame of another site is another element", () => {
    const [ours, theirs] = [page([el("button", "Pay")]), page([el("button", "Pay")], "https://evil.example")];
    const nodes = [...ours, ...theirs];
    expect(matches(nodes, described(nodes, named(ours, "Pay")))).toEqual([named(ours, "Pay")]);
    // The heading of one frame says nothing of the next one.
    const after = [...page([el("heading", "Ours")]), ...theirs];
    expect(described(after, named(theirs, "Pay")).within).toEqual([]);
  });

  it("a lookalike with invisible characters counts as the same", () => {
    const nodes = page([el("button", "Delete"), el("button", "De\u200Blete ")]);
    expect(matches(nodes, described(nodes, named(nodes, "Delete")))).toHaveLength(2);
  });

  it("nothing is said of an unnamed element, a secret field, or one in a frame without a site", () => {
    const nodes = page([
      el("button", " \u200B"),
      el("textbox", "Password", [], { secret: true }),
      el("combobox", "Expiry", [el("option", "2031")], { secret: true }),
    ]);
    for (const name of [" \u200B", "Password", "2031"]) {
      expect(targetOf(nodes, named(nodes, name))).toBeNull();
    }
    const opaque = page([el("button", "Go")], "null");
    expect(targetOf(opaque, named(opaque, "Go"))).toBeNull();
  });

  it("nothing is said when the name, a zone or the row holds a secret", () => {
    const hidden = { redacted: true };
    const card = "Card 4111 1111 1111 1111";
    for (const nodes of [
      page([el("button", "Go", [], hidden)]),
      page([el("form", "x", [el("button", "Go")], hidden)]),
      page([el("heading", "x", [], hidden), el("button", "Go")]),
      page([row([el("StaticText", "x", [], hidden)], "Go"), row([text("B")], "Go")]),
      page([el("heading", card), el("button", "Go")]),
      page([row([text(card)], "Go"), row([text("B")], "Go")]),
    ]) {
      expect(targetOf(nodes, named(nodes, "Go"))).toBeNull();
    }
    const cards = page([el("button", card)]);
    expect(targetOf(cards, named(cards, card))).toBeNull();
  });

  it("nothing is said of what would not fit in a file", () => {
    const long = page([el("button", "x".repeat(5000))]);
    expect(targetOf(long, named(long, "x".repeat(5000)))).toBeNull();
    let deep = el("button", "Go");
    for (let i = 0; i < 30; i++) {
      deep = el("region", `R${String(i)}`, [deep]);
    }
    const nodes = page([deep]);
    expect(targetOf(nodes, named(nodes, "Go"))).toBeNull();
  });

  it("survive a cycle, and a huge deep tree of lookalikes", () => {
    const cycle: AxNode[] = [
      { nodeId: "1", role: { value: "row" }, name: { value: "" }, childIds: ["2"], origin: SITE },
      { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "A" }, childIds: ["1", "2"], origin: SITE },
    ];
    expect(matches(cycle, described(cycle, named(cycle, "A")))).toHaveLength(1);

    const deep: AxNode[] = [];
    for (let i = 0; i < 20_000; i++) {
      const id = String(i);
      const next = i + 1 < 20_000 ? [String(i + 1)] : [];
      deep.push({ nodeId: id, ...(i === 0 ? {} : { parentId: String(i - 1) }), role: { value: "listitem" }, childIds: [`b${id}`, ...next], origin: SITE });
      deep.push({ nodeId: `b${id}`, parentId: id, role: { value: "button" }, name: { value: "Delete" }, origin: SITE });
    }
    const start = Date.now();
    expect(matches(deep, { role: "button", name: "Delete", within: [], frame: SITE })).toHaveLength(20_000);
    const last = deep.at(-1);
    expect(last === undefined ? null : targetOf(deep, last)).not.toBeNull();
    expect(matches(deep, { role: "button", name: "Delete", within: [], frame: SITE, row: "x" })).toEqual([]);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
