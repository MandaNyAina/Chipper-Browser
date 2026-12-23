import { describe, expect, it } from "vitest";
import type { SaveChoices } from "../../shared/cleanup";
import { LibraryError, type LibraryStep, type Target } from "../../shared/library";
import type { Trace } from "../../shared/trace";
import { draftOf, entryOf, mergeCleanup, stepsForModel } from "./saving";

const SHOP = "https://shop.example";
const ROW: Target = { role: "button", name: "Edit", within: ["Orders"], frame: SHOP, row: "#1 {{x}} Ann Paid" };
const STEPS: LibraryStep[] = [
  { do: "open", url: `${SHOP}/orders?q=shoes` },
  { do: "click", target: ROW, sensitive: true },
  { do: "type", target: { role: "textbox", name: "Note", within: [], frame: SHOP }, text: "Hi {{you}}" },
  { do: "expect", text: "Saved" },
];
const CARD = "4111 1111 1111 1111";
const TRACE: Trace = {
  steps: STEPS,
  rowCells: [[], [
    { column: "Order", text: "#1 {x}", isUnique: true },
    { column: "Status", text: "Paid", isUnique: false },
    { column: "Card", text: CARD, isUnique: true },
    { column: "Key", text: "ghp_abcdefghijklmnopqrstuvwxyz0123", isUnique: true },
  ], [], []],
  blocked: null, needsUser: true,
};
const choose = (more: Partial<SaveChoices> = {}): SaveChoices => ({ drop: [], params: [], rows: [], cleared: [], ...more });
const NAMED = { name: "Edit an order", kind: "test", description: "" } as const;

describe("entryOf", () => {
  it("is made of the recorded steps", () => {
    expect(entryOf(TRACE, choose(), NAMED)).toEqual({ version: 1, ...NAMED, params: [], needsUser: true, steps: STEPS });
  });

  it("tells the row by the cell chosen, escaped, and by nothing else of the page", () => {
    const entry = entryOf(TRACE, choose({ rows: [{ step: 1, column: "Order" }] }), NAMED);
    expect(entry.steps[1]).toEqual({ do: "click", target: { ...ROW, row: "#1 {{x}}", column: "Order" }, sensitive: true });
    expect(JSON.stringify(entry)).not.toContain("Paid");
    expect(JSON.stringify(entry)).not.toContain("4111");
  });

  it("the cell chosen can be a parameter", () => {
    const entry = entryOf(TRACE, choose({ rows: [{ step: 1, column: "Order" }], params: [{ step: 1, field: "row", part: "#1 {x}", name: "order" }] }), NAMED);
    expect(entry).toMatchObject({ params: [{ name: "order", default: "#1 {x}" }], steps: [{}, { target: { row: "{order}", column: "Order" } }, {}, {}] });
  });

  it("refuses a cell that is not alone, not there, or looks like a card number or a key", () => {
    for (const row of [{ step: 1, column: "Status" }, { step: 1, column: "Client" }, { step: 2, column: "Order" }, { step: 1, column: "Card" }, { step: 1, column: "Key" }]) {
      expect(() => entryOf(TRACE, choose({ rows: [row] }), NAMED), row.column).toThrow(LibraryError);
    }
  });

  it("leaves out the default values that the user cleared", () => {
    const params = [{ step: 3, field: "text", part: "Saved", name: "result" }];
    expect(entryOf(TRACE, choose({ params, cleared: ["result"] }), NAMED).params).toEqual([{ name: "result" }]);
    expect(() => entryOf(TRACE, choose({ params, cleared: ["other"] }), NAMED)).toThrow(LibraryError);
  });

  it("needs a name, and no secret in what the user wrote", () => {
    expect(() => entryOf(TRACE, choose(), { ...NAMED, name: "  " })).toThrow("Enter a name.");
    for (const text of [`Pay with ${CARD}`, "sk-abcdefghij0123456789"]) {
      expect(() => entryOf(TRACE, choose(), { ...NAMED, name: text }), text).toThrow(LibraryError);
      expect(() => entryOf(TRACE, choose(), { ...NAMED, description: text }), text).toThrow(LibraryError);
    }
  });

  it("refuses a value that only reads as a card number once decoded", () => {
    const steps: LibraryStep[] = [{ do: "open", url: `${SHOP}/?c=4111+1111+1111+1111` }];
    const params = [{ step: 0, field: "url", part: "4111+1111+1111+1111", name: "c" }];
    expect(() => entryOf({ ...TRACE, steps, rowCells: [[]] }, choose({ params }), NAMED)).toThrow(LibraryError);
  });

  it("refuses a blocked trace", () => {
    expect(() => entryOf({ ...TRACE, blocked: "Step 2: no." }, choose(), NAMED)).toThrow("Step 2: no.");
  });
});

describe("draftOf", () => {
  it("shows every step, removed ones too, with the literal braces apart from the parameters", () => {
    const draft = draftOf(TRACE, choose({ drop: [3], params: [{ step: 2, field: "text", part: "Hi", name: "word" }] }), []);
    expect(draft.steps.map(({ label, dropped }) => [label, dropped])).toEqual([["Open", false], ["Click", false], ["Type", false], ["Check that the page shows", true]]);
    expect(draft.steps[2]).toMatchObject({
      element: "“Note” textbox",
      values: [{ field: "text", parts: [{ text: "word", isParam: true }, { text: " {you}", isParam: false }], part: " {you}" }],
    });
    expect(draft.params).toEqual([{ name: "word", default: "Hi" }]);
    expect(draft.needsUser).toBe(true);
  });

  it("offers only the cells that can tell the row", () => {
    const { steps } = draftOf(TRACE, choose({ rows: [{ step: 1, column: "Order" }] }), []);
    expect(steps[1]?.row).toEqual({ recorded: null, chosen: "Order", columns: [{ column: "Order", label: "Order", text: "#1 {x}" }] });
    expect(steps[1]?.values).toEqual([{ field: "row", parts: [{ text: "#1 {x}", isParam: false }], part: "#1 {x}" }]);
    expect(steps[2]?.row).toBeNull();
    expect(JSON.stringify(steps)).not.toContain("4111");
  });

  it("says which openings ask on every run, by their place in the recording", () => {
    const steps: LibraryStep[] = [{ do: "open", url: `${SHOP}/` }, { do: "scroll", direction: "up" }, { do: "open", url: "https://b.example/" }];
    const draft = draftOf({ ...TRACE, steps, rowCells: [[], [], []] }, choose({ drop: [1] }), ["shop.example"]);
    expect(draft.steps.map(({ asks }) => asks)).toEqual([false, false, true]);
  });

  it("suggests the last value of an address", () => {
    const suggested = (url: string) => draftOf({ ...TRACE, steps: [{ do: "open", url }], rowCells: [[]] }, choose(), []).steps[0]?.values[0]?.part;
    expect(suggested(`${SHOP}/a?x=1&q=blue+shoes`)).toBe("blue+shoes");
    expect(suggested(`${SHOP}/orders/42`)).toBe("42");
    expect(suggested(`${SHOP}/orders/`)).toBe("orders");
    expect(suggested(`${SHOP}/`)).toBeNull();
  });

  it("marks what cannot be seen in what the page wrote", () => {
    const steps: LibraryStep[] = [{ do: "open", url: `${SHOP}/` }, { do: "click", target: { ...ROW, name: "Edit\u202e" } }];
    expect(draftOf({ ...TRACE, steps, rowCells: [[], []] }, choose(), []).steps[1]?.element).toBe("“Edit\ufffd” button");
  });
});

describe("stepsForModel", () => {
  it("gives the steps as they read, numbered, and no text of a row", () => {
    const text = stepsForModel(TRACE, choose());
    expect(JSON.parse(text)).toEqual([
      { step: 0, do: "open", url: `${SHOP}/orders?q=shoes` },
      { step: 1, do: "click", target: { role: "button", name: "Edit", within: ["Orders"], frame: SHOP, hasRow: true }, sensitive: true },
      { step: 2, do: "type", target: { role: "textbox", name: "Note", within: [], frame: SHOP }, text: "Hi {you}" },
      { step: 3, do: "expect", text: "Saved" },
    ]);
    const chosen = stepsForModel(TRACE, choose({ rows: [{ step: 1, column: "Order" }], params: [{ step: 1, field: "row", part: "#1", name: "order" }] }));
    for (const hidden of ["Ann", "Paid", "#1", "4111", "Order\""]) {
      expect(text, hidden).not.toContain(hidden);
      expect(chosen, hidden).not.toContain(hidden);
    }
  });

  it("leaves out what the user removed, with the numbers of the recording, and the values already named", () => {
    const params = [{ step: 3, field: "text", part: "Saved", name: "result" }];
    const text = stepsForModel(TRACE, choose({ drop: [2], params }));
    expect((JSON.parse(text) as { step: number }[]).map(({ step }) => step)).toEqual([0, 1, 3]);
    expect(JSON.parse(text)).toContainEqual({ step: 3, do: "expect", text: "{result}" });
    for (const hidden of ["Hi", "Saved"]) {
      expect(text, hidden).not.toContain(hidden);
    }
  });
});

describe("mergeCleanup", () => {
  const propose = (more: object = {}) => ({ drop: [], params: [], name: "n", description: "", ...more });
  const word = { step: 2, field: "text", part: "Hi", name: "word" };

  it("a step the user removed stays removed, with those the model removes", () => {
    expect(mergeCleanup(TRACE, choose({ drop: [2] }), propose({ drop: [1] })).drop).toEqual([2, 1]);
    expect(mergeCleanup(TRACE, choose({ drop: [2] }), propose({ drop: [2] })).drop).toEqual([2]);
    expect(mergeCleanup(TRACE, choose({ drop: [2] }), propose({ params: [word] }))).toMatchObject({ drop: [2], params: [] });
  });

  it("the parameters of the user stay, first, and what the model wants in their place is ignored", () => {
    const mine = choose({ params: [word] });
    const shoes = { step: 0, field: "url", part: "shoes", name: "search" };
    const merged = mergeCleanup(TRACE, mine, propose({ params: [{ ...word, name: "greeting" }, shoes] }));
    expect(merged).toEqual(choose({ params: [word, shoes] }));
    expect(mergeCleanup(TRACE, mine, propose({ params: [{ ...shoes, name: "word" }] }))).toEqual(mine);
    expect(mergeCleanup(TRACE, mine, propose({ drop: [1, 2] }))).toEqual(choose({ drop: [1], params: [word] }));
  });

  it("a default that the user cleared stays cleared", () => {
    const mine = choose({ params: [word], cleared: ["word"] });
    expect(mergeCleanup(TRACE, mine, propose({ drop: [1] }))).toEqual({ ...mine, drop: [1] });
  });

  it("the column and the parameter of a row stay", () => {
    const mine = choose({ rows: [{ step: 1, column: "Order" }], params: [{ step: 1, field: "row", part: "#1 {x}", name: "order" }] });
    const merged = mergeCleanup(TRACE, mine, propose({ params: [word] }));
    expect(merged).toEqual({ ...mine, params: [...mine.params, word] });
    expect(entryOf(TRACE, merged, NAMED).steps[1]).toMatchObject({ target: { row: "{order}", column: "Order" } });
  });

  it("refuses the whole of a proposal that names a row, removes a check or does not fit the recording", () => {
    for (const bad of [
      { params: [{ step: 1, field: "row", part: "Ann", name: "client" }] }, { drop: [3] }, { drop: [0] }, { drop: [9] }, { drop: [1, 1] },
      { params: [{ ...word, part: "Bye" }] }, { params: [word, { ...word, step: 1, field: "name" }] },
    ]) {
      expect(() => mergeCleanup(TRACE, choose(), propose(bad)), JSON.stringify(bad)).toThrow(LibraryError);
    }
  });
});
