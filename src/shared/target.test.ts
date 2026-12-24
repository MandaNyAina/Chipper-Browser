import { describe, expect, it } from "vitest";
import type { AxNode } from "./ax-snapshot";
import { fill, type Target } from "./library";
import { dialogText, matches, placeFor, rowCells, showsCard, targetOf } from "./target";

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

const remove = el("button", "Delete", [text("Delete")]);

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
    expect(target.row).toBe("Order 12");
    expect(matches(nodes, target)).toEqual([named(nodes, "Delete", 1)]);
    expect(matches(nodes, { ...target, row: "Order 1" })).toEqual([named(nodes, "Delete", 0)]);
  });

  it("a row that is gone is not taken for one that contains its text", () => {
    const people = (...names: string[]): AxNode[] => page(names.map((name) => el("listitem", "", [text(name), remove])));
    const before = people("Smith", "Bob");
    expect(matches(people("John Smith", "Bob"), described(before, named(before, "Delete")))).toEqual([]);
  });

  it("the row is told even when it is the only one: another single row is not it", () => {
    const one = page([row([text("Order 1"), text("Paid")])]);
    const target = described(one, named(one, "Delete"));
    expect(target.row).toBe("Order 1 Paid");
    expect(matches(page([row([text("Order 2"), text("Paid")])]), target)).toEqual([]);
  });

  it("no cell is ever guessed to name the row, however unique it is", () => {
    const states = ["Paid", "New", "Sent", "Lost"];
    const nodes = page([el("table", "", states.map((state, index) => row([text(`Order 100${String(index)}`), text(state)])))]);
    const target = described(nodes, named(nodes, "Delete"));
    expect(target).toMatchObject({ row: "Order 1000 Paid" });
    expect(target.column).toBeUndefined();
    // One cell of a row is not its text.
    expect(matches(nodes, { ...target, row: "Paid" })).toEqual([]);
    expect(matches(nodes, { ...target, row: "Order 1000" })).toEqual([]);
  });

  const orders = (...rows: readonly (readonly [string, string, string])[]): AxNode[] =>
    page([
      el("table", "", [
        el("row", "", ["Order", "Client", "Seller", "Action"].map((name) => el("columnheader", name, [text(name)]))),
        ...rows.map(([order, client, seller]) =>
          el("row", "", [el("rowheader", order, [text(order)]), el("cell", "", [text(client)]), el("cell", "", [text(seller)]), el("cell", "", [remove])]),
        ),
      ]),
    ]);

  it("a row header stands for its row, whatever changes beside it", () => {
    const nodes = orders(["1001", "Ann", "Bob"], ["1002", "Bob", "Ann"]);
    const target = described(nodes, named(nodes, "Delete"));
    expect(target).toMatchObject({ row: "1001", column: "Order" });
    const later = orders(["1002", "Ann", "Bob"], ["1001", "Cid", "Cid"]);
    expect(matches(later, target)).toEqual([named(later, "Delete", 1)]);
    // A header that two rows share names neither.
    const twice = orders(["1001", "Ann", "Bob"], ["1001", "Bob", "Ann"]);
    expect(described(twice, named(twice, "Delete"))).toMatchObject({ row: "1001 Ann Bob" });
    expect(described(twice, named(twice, "Delete")).column).toBeUndefined();
  });

  it("with a column, only the cell of that column is compared", () => {
    const nodes = orders(["1001", "Ann", "Bob"], ["1002", "Bob", "Ann"]);
    const target: Target = { role: "button", name: "Delete", within: [], frame: SITE, row: "Bob", column: "Client" };
    expect(matches(nodes, target)).toEqual([named(nodes, "Delete", 1)]);
    expect(matches(nodes, { ...target, column: "Seller" })).toEqual([named(nodes, "Delete", 0)]);
    for (const other of [{ column: "Price" }, { column: "1" }, { row: "Bo" }, { row: "1002 Bob Ann" }]) {
      expect(matches(nodes, { ...target, ...other })).toEqual([]);
    }
    const bare = page([el("table", "", [row([text("1001"), text("Ann")]), row([text("Ann"), text("Bob")])])]);
    expect(matches(bare, { ...target, row: "Ann", column: "1" })).toEqual([named(bare, "Delete", 0)]);
  });

  it("the cells of a row are told with their columns, and whether each is enough", () => {
    const nodes = orders(["1001", "Ann", "Bob"], ["1002", "Ann", "Cid"]);
    expect(rowCells(nodes, named(nodes, "Delete"))).toEqual([
      { column: "Order", text: "1001", isUnique: true },
      { column: "Client", text: "Ann", isUnique: false },
      { column: "Seller", text: "Bob", isUnique: true },
    ]);
    // Same headers, a number as a header, and another number of cells: the index then.
    const head = (...names: string[]): Tree => el("row", "", names.map((name) => el("columnheader", name, [text(name)])));
    const odd = page([el("table", "", [head("Name", "Name", "2024", ""), row([text("a"), text("b"), text("c")])])]);
    expect(rowCells(odd, named(odd, "Delete")).map(({ column }) => column)).toEqual(["0", "1", "2"]);
    const short = page([el("table", "", [head("Name"), row([text("a")])])]);
    expect(rowCells(short, named(short, "Delete")).map(({ column }) => column)).toEqual(["0"]);
    const list = page([el("listitem", "", [text("a"), remove])]);
    expect(rowCells(list, named(list, "Delete"))).toEqual([]);
    const secret = page([row([el("StaticText", "x", [], { redacted: true })])]);
    expect(rowCells(secret, named(secret, "Delete"))).toEqual([]);
    const card = page([row([text("4111 1111 1111 1111"), text("Ann")])]);
    expect(rowCells(card, named(card, "Delete")).map((cell) => cell.text)).toEqual(["Ann"]);
  });

  it("the text of controls does not name a row: the row around it does", () => {
    const actions = el("list", "", [el("listitem", "", [el("button", "Edit", [text("Edit")]), text("|"), remove])]);
    const nodes = page([row([text("Order 1")], "Open"), el("row", "", [el("cell", "", [text("Order 2")]), el("cell", "", [actions])])]);
    expect(described(nodes, named(nodes, "Delete")).row).toBe("Order 2 |");
    const links = page([el("row", "", [el("cell", "", [text("Order 2")]), el("cell", "", [el("listitem", "", [el("link", "Edit", [text("Edit")]), el("link", "Delete", [text("Delete")])])])])]);
    expect(described(links, named(links, "Delete")).row).toBe("Order 2 Edit");
    const inner = page(["1", "2"].map((n) => row([text(`Order ${n}`), el("listitem", "", [text("Actions"), el("button", "Go", [text("Go")])])])));
    expect(described(inner, named(inner, "Go", 1)).row).toBe("Order 2 Actions");
    const alone = page([el("listitem", "", [remove])]);
    expect(targetOf(alone, named(alone, "Delete"))).toBeNull();
  });

  it("a link alone in its list item is named by itself, until its row says more", () => {
    const menu = page(["Home", "Settings"].map((name) => el("listitem", "", [el("link", name, [text(name)])])));
    const target = described(menu, named(menu, "Settings"));
    expect(target.row).toBe("Settings");
    expect(matches(menu, target)).toEqual([named(menu, "Settings")]);
    expect(matches(page([el("listitem", "", [text("Ann"), el("link", "Settings", [text("Settings")])])]), target)).toEqual([]);
  });

  const link = (name: string): Tree => el("link", name, [text(name)]);
  const item = (...children: readonly Tree[]): Tree => el("listitem", "", children);

  it("other links, pictures and list numbers alone never name a row", () => {
    for (const [inside, name] of [
      [[link("Edit"), link("Delete")], "Delete"],
      [[el("image", "File"), remove], "Delete"],
      [[el("image", "File 7"), link("Delete")], "Delete"],
      [[el("link", "Edit"), link("Delete")], "Delete"],
      [[el("button", "Edit", [text("Edit")]), link("Delete")], "Delete"],
      [[el("ListMarker", "1. ", [text("1. ")]), remove], "Delete"],
    ] as const) {
      const nodes = page([item(...inside)]);
      expect(targetOf(nodes, named(nodes, name))).toBeNull();
      const around = page([row([text("Order 2"), item(...inside)], "Open")]);
      expect(described(around, named(around, name)).row).toContain("Order 2");
    }
    // Beside a text they stay: "Paid" alone would fit the next paid order.
    const nodes = page([row([link("Ann"), text("Paid")])]);
    expect(described(nodes, named(nodes, "Delete")).row).toBe("Ann Paid");
  });

  it("a link with a number or an address names its row", () => {
    for (const name of ["#1001", "ann@shop.example"]) {
      for (const nodes of [page([item(link(name), remove)]), page([item(link(name), link("Delete"))]), page([row([link(name)])])]) {
        const target = described(nodes, named(nodes, "Delete"));
        expect(target.row).toBe(name);
        expect(matches(nodes, target)).toEqual([named(nodes, "Delete")]);
      }
    }
  });

  it("a menu can be recorded, but not a lone link that a row around it may explain", () => {
    const marker = el("ListMarker", "• ", [text("• ")]);
    const menu = page([el("list", "", [item(marker, link("Home")), item(link("Products"), el("list", "", [item(link("Shoes"))]))])]);
    for (const name of ["Home", "Products"]) {
      const target = described(menu, named(menu, name));
      expect(target.row).toBe(name);
      expect(matches(menu, target)).toEqual([named(menu, name)]);
    }
    for (const nodes of [
      page([item(link("Ann"), el("list", "", [item(link("Delete"))]))]),
      page([row([link("Ann"), item(link("Delete"))], "Open")]),
      page([el("row", "", [el("cell", "", [link("Delete")])])]),
    ]) {
      expect(targetOf(nodes, named(nodes, "Delete"))).toBeNull();
    }
  });

  it("a target without a row is not in one", () => {
    const bare = page([el("button", "Delete")]);
    const target = described(bare, named(bare, "Delete"));
    expect(target.row).toBeUndefined();
    for (const role of ["row", "listitem", "article", "LayoutTableRow"]) {
      expect(matches(page([el(role, "", [text("Order 2"), remove])]), target)).toEqual([]);
      expect(matches(page([el(role, "", [remove])]), target)).toEqual([]);
    }
  });

  it("an article is a row", () => {
    const nodes = page(["Post 1", "Post 2"].map((name) => el("article", "", [text(name), remove])));
    expect(described(nodes, named(nodes, "Delete", 1)).row).toBe("Post 2");
  });

  it("a row that cannot be read may be the right one too", () => {
    const readable = row([text("Order 1")]);
    const before = page([readable]);
    const target = described(before, named(before, "Delete"));
    for (const other of [row([el("StaticText", "x", [], { redacted: true })]), row([text("x".repeat(5000))])]) {
      expect(matches(page([readable, other]), target)).toHaveLength(2);
      expect(matches(page([readable, other]), { ...target, column: "0" })).toHaveLength(2);
      expect(matches(page([other]), target)).toEqual([]);
      const nodes = page([other]);
      expect(targetOf(nodes, named(nodes, "Delete"))).toBeNull();
    }
  });

  it("several matches when the row does not help", () => {
    const twins = page([row([text("Same")]), row([text("Same")])]);
    expect(matches(twins, described(twins, named(twins, "Delete")))).toHaveLength(2);
    const bare = page([el("button", "Delete"), el("button", "Delete")]);
    expect(matches(bare, described(bare, named(bare, "Delete")))).toHaveLength(2);
  });

  it("a card number is seen inside a longer run of digits", () => {
    for (const name of ["Ref 9 4111 1111 1111 1111", "4111111111111111 12 34", "00004111111111111111000", "4222222222222"]) {
      const nodes = page([el("button", name)]);
      expect(targetOf(nodes, named(nodes, name))).toBeNull();
    }
    const nodes = page([el("button", "Order 123456789012")]);
    expect(targetOf(nodes, named(nodes, "Order 123456789012"))).not.toBeNull();
  });

  it("braces in a row come back as they were", () => {
    const nodes = page([row([text("Hi {name}")]), row([text("Hi {{x}}")])]);
    const target = described(nodes, named(nodes, "Delete"));
    expect(target.row).toBe("Hi {{name}}");
    expect(matches(nodes, replayed(target))).toEqual([named(nodes, "Delete")]);
  });

  it("a row says nothing of what its fields hold", () => {
    const field = (value: string): Tree => el("textbox", "Note", [text(value)]);
    const nodes = page([row([text("A"), field("typed")]), row([text("B"), field("typed")])]);
    expect(described(nodes, named(nodes, "Delete")).row).toBe("A");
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
      { nodeId: "1", role: { value: "group" }, name: { value: "" }, childIds: ["2"], origin: SITE },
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
    expect(matches(deep, { role: "button", name: "Delete", within: [], frame: SITE })).toEqual([]);
    const last = deep.at(-1);
    expect(last === undefined ? null : targetOf(deep, last)).toBeNull();
    expect(matches(deep, { role: "button", name: "Delete", within: [], frame: SITE, row: "x" })).toEqual([]);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe("showsCard", () => {
  it.each(["4111111111111111", '{"n":"4111 1111 1111 1111"}', "4111-1111-1111-1111", "3782 822463 10005"])("sees %s", (text) => {
    expect(showsCard(text)).toBe(true);
  });
  // Ordinary in the answer of an API: hiding it for them would hide most answers.
  it.each(["1766488800000", "0.4111111111111111", "2026-01-01 2026-02-02", "41111111111111112222222", "4111111111111112"])("not %s", (text) => {
    expect(showsCard(text)).toBe(false);
  });
});

describe("what an approval that lasts knows of an element", () => {
  const target = { role: "button", name: "Delete", within: [], frame: "https://a.example" };
  /** The place of the button "Delete" of a page. */
  const placeOf = (children: readonly Tree[]): unknown => {
    const nodes = page(children);
    const node = named(nodes, "Delete");
    return placeFor(targetOf(nodes, node), true, "text", [1, 1], dialogText(nodes, node));
  };

  it("a name that is alone, in no row, under no heading and in no zone, is enough", () => {
    expect(placeFor(target, true, "text", [1, 1])).toBe("alone");
    expect(placeOf([remove])).toBe("alone");
  });

  it("a name that others spell in another way is told as such", () => {
    expect(placeFor(target, false, "text", [1, 2])).toMatchObject({ text: "with this exact name" });
  });

  it("two headings at one address are two places", () => {
    const under = (heading: string): unknown => placeOf([el("heading", heading, [text(heading)]), remove]);
    expect(under("Draft")).toEqual(under("Draft"));
    expect(under("Draft")).not.toEqual(under("Main site"));
    expect(under("Draft")).toMatchObject({ text: 'within "Draft"' });
  });

  it.each(["dialog", "alertdialog"])("two of the same %s are told apart by their text, with a name or without", (role) => {
    for (const name of ["", "Are you sure?"]) {
      const inside = (what: string): unknown => placeOf([el(role, name, [el("paragraph", "", [text(what)]), remove])]);
      expect(inside("Delete the draft")).toEqual(inside("Delete the draft"));
      expect(inside("Delete the draft")).not.toEqual(inside("Delete the account"));
      expect(inside("Delete the draft")).not.toBe("alone");
      expect(inside("Delete the draft")).toMatchObject({ text: expect.stringContaining("dialog shows this same text") as string });
    }
  });

  it("the text of a dialog is that of the outermost one, without what its fields hold", () => {
    const inside = (outer: string, typed: string): unknown =>
      placeOf([el("dialog", "", [text(outer), el("textbox", "Why", [text(typed)]), el("dialog", "", [text("Sure?"), remove])])]);
    expect(inside("Order 1", "a")).toEqual(inside("Order 1", "b"));
    expect(inside("Order 1", "a")).not.toEqual(inside("Order 2", "a"));
  });

  it("in a dialog that hides a secret, only the whole page can tell", () => {
    const nodes = page([el("dialog", "", [el("StaticText", "x", [], { redacted: true }), remove])]);
    const node = named(nodes, "Delete");
    expect(dialogText(nodes, node)).toBeNull();
    expect(placeFor(targetOf(nodes, node), true, null, [1, 1], null)).toBe("unknown");
    expect(placeFor(targetOf(nodes, node), true, "text", [1, 1], null)).toMatchObject({ text: expect.stringContaining("at this place") as string });
  });

  it("its row counts, also when it is alone in its list", () => {
    const place = (row: string, isUnique: boolean): unknown => placeFor({ ...target, row }, isUnique, "text", [1, 2]);
    expect(place('Al"ice', true)).toEqual(place('Al"ice', false));
    expect(place('Al"ice', true)).toMatchObject({ text: 'in the row "Al\\"ice"' });
    expect(place("Bob", true)).not.toEqual(place("Alice", true));
  });

  it("one that no description fits is known by its rank in a page that shows the same text", () => {
    const place = (text: string | null, rank = 1): unknown => placeFor(null, false, text, [rank, 2]);
    expect(place("a")).toEqual(place("a"));
    expect(place("a")).not.toEqual(place("b"));
    expect(place("a")).not.toEqual(place("a", 2));
    expect(place(null)).toBe("unknown");
  });
});

describe("a row recorded for a replay", () => {
  const table = (header: string, ...rows: readonly (readonly [string, string])[]): AxNode[] =>
    page([
      el("table", "", [
        el("row", "", [header, "Status", "Action"].map((name) => el("columnheader", name, [text(name)]))),
        ...rows.map(([id, status]) => row([text(id), text(status)])),
      ]),
    ]);
  const recorded = (nodes: AxNode[], index = 0): Target => {
    const target = targetOf(nodes, named(nodes, "Delete", index), { isRecorded: true });
    if (target === null) {
      throw new Error("not described");
    }
    return target;
  };

  it.each([["Order", "#1042"], ["Invoice no.", "INV-2024-003"], ["Email", "ann@shop.example"], ["ID", "ORD1042"]])("is named by its identifier, so that its status may change: %s", (header, id) => {
    const nodes = table(header, [id, "Paid"], ["#9999", "New"]);
    const target = recorded(nodes);
    expect(target).toMatchObject({ row: id, column: header });
    const later = table(header, ["#9999", "Paid"], [id, "Shipped"]);
    expect(matches(later, replayed(target))).toEqual([named(later, "Delete", 1)]);
    expect(matches(table(header, ["#9999", "Paid"]), replayed(target))).toEqual([]);
  });

  it.each([
    ["a header that names no identifier", "Client", "#1042"],
    ["a count", "Order", "12"],
    ["a position", "No.", "#3"],
    ["a date", "Order date", "2026-12-24"],
    ["an amount", "Order", "€1042"],
  ])("keeps the whole row for %s", (_what, header, value) => {
    const nodes = table(header, [value, "Paid"], ["other", "New"]);
    expect(recorded(nodes)).toMatchObject({ row: `${value} Paid` });
  });

  it("is not named by an address of mail beside a number that names the record", () => {
    const tickets = (...rows: readonly (readonly [string, string])[]): AxNode[] =>
      page([
        el("table", "", [
          el("row", "", ["Ticket", "Assignee email", "Action"].map((name) => el("columnheader", name, [text(name)]))),
          ...rows.map(([id, mail]) => row([text(id), text(mail)])),
        ]),
      ]);
    const target = recorded(tickets(["1042", "ann@shop.example"], ["1043", "bob@shop.example"]));
    // Ticket 1042 is gone: the other one of the same person is not it.
    expect(matches(tickets(["2001", "ann@shop.example"]), replayed(target))).toEqual([]);
  });

  it("keeps the whole row when two rows share the identifier", () => {
    const nodes = table("Order", ["#1042", "Paid"], ["#1042", "New"]);
    expect(recorded(nodes)).toMatchObject({ row: "#1042 Paid" });
  });

  it("is told whole for an approval that lasts: what changes in it asks again", () => {
    const nodes = table("Order", ["#1042", "Paid"]);
    expect(described(nodes, named(nodes, "Delete")).row).toBe("#1042 Paid");
  });
});

describe("a heading with a count or a date of update", () => {
  const list = (heading: string, extra: readonly Tree[] = []): AxNode[] => page([el("heading", heading), el("button", "Refresh"), ...extra]);
  const target = (heading: string): Target => ({ role: "button", name: "Refresh", within: [heading], frame: SITE });

  it.each([
    ["Orders (12)", "Orders (13)"], ["Orders (1,204)", "Orders (7)"], ["Inbox [3]", "Inbox"], ["12 orders", "1 order"],
    ["Orders · 12 results", "Orders · 3 results"], ["Sales, updated 12:05", "Sales, updated 9:41"], ["Balance as of 24 December 2026", "Balance as of 2 January 2027"],
    ["Today, 24 Dec", "Today, 25 Dec"],
  ])("still finds what is under it: %s then %s", (before, after) => {
    const nodes = list(after);
    expect(matches(nodes, target(before))).toEqual([named(nodes, "Refresh")]);
  });

  it.each([
    ["Order #1042", "Order #1043"], ["Invoice 1042", "Invoice 1043"], ["Room (12)", "Room (14)"], ["Plan (2025)", "Plan (2026)"],
    ["Bookings 24 December 2026", "Bookings 25 December 2026"], ["Updated terms of Ann", "Updated terms of Bob"], ["Orders (12)", "Returns (12)"],
  ])("takes no other heading for it: %s then %s", (before, after) => {
    expect(matches(list(after), target(before))).toEqual([]);
  });

  it("chooses none when the count was what told two apart", () => {
    const nodes = page([el("heading", "Orders (1)"), el("button", "Refresh"), el("heading", "Orders (2)"), el("button", "Refresh")]);
    expect(matches(nodes, target("Orders (9)"))).toHaveLength(2);
  });

  it("prefers the heading that is the same", () => {
    const nodes = page([el("heading", "Orders (1)"), el("button", "Refresh"), el("heading", "Orders (2)"), el("button", "Refresh")]);
    expect(matches(nodes, target("Orders (2)"))).toEqual([named(nodes, "Refresh", 1)]);
  });

  it("does not loosen the name of a dialog", () => {
    const nodes = page([el("dialog", "Delete files (3)", [el("button", "Refresh")])]);
    expect(matches(nodes, target("Delete files (2)"))).toEqual([]);
  });
});
