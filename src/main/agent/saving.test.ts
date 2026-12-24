import { describe, expect, it } from "vitest";
import type { SaveChoices } from "../../shared/cleanup";
import { LibraryError, type LibraryStep, parseEntry, type RequestStep, type Target } from "../../shared/library";
import type { Trace } from "../../shared/trace";
import { draftOf, entryOf, mergeCleanup, shownStep, stepsForModel } from "./saving";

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

describe("a request", () => {
  const REQUEST: LibraryStep = {
    do: "request", answer: "json", extract: [{ path: "data.orders", as: "orders" }], stream: { endMarker: "[DONE]", timeoutMs: 90_000 },
    request: {
      method: "GET", url: `${SHOP}/api/orders?from=2026-01-01&note=a%E2%80%AEb`, headers: { accept: "text/html", "x-csrf-token": "" }, body: null,
      holes: [{ at: "/headers/x-csrf-token", value: { ref: "meta", name: "csrf-token" } }],
    },
  };
  const trace: Trace = { steps: [{ do: "open", url: `${SHOP}/` }, REQUEST, { do: "read", target: null, as: "page", settled: true }], rowCells: [[], [], []], blocked: null, needsUser: false };
  const FROM = { step: 1, field: "/query/0", part: "2026-01-01", name: "from" };
  const ACTION = { ...NAMED, kind: "action" } as const;

  it("is saved as version 2, never as a test", () => {
    const entry = entryOf(trace, choose({ params: [FROM] }), ACTION);
    expect(entry).toMatchObject({ version: 2, params: [{ name: "from", default: "2026-01-01" }] });
    expect(parseEntry(JSON.parse(JSON.stringify(entry)))).toEqual(entry);
    expect(() => entryOf(trace, choose(), NAMED)).toThrow("A test cannot send requests.");
    expect(entryOf(trace, choose({ drop: [1] }), NAMED).version).toBe(2); // A read that waits.
    expect(entryOf(trace, choose({ drop: [1, 2] }), NAMED).version).toBe(1);
  });

  it("shows its method, its address, every field, and references by their name", () => {
    const step = draftOf(trace, choose({ params: [FROM] }), []).steps[1];
    expect(step).toMatchObject({ label: "Send GET", address: [{ text: `${SHOP}/api/orders?from=`, isParam: false }, { text: "from", isParam: true }, { text: "&note=a%E2%80%AEb", isParam: false }] });
    expect(step?.values).toEqual([
      { field: "/path/0", label: "path", parts: [{ text: "api", isParam: false }], part: "api" },
      { field: "/path/1", label: "path", parts: [{ text: "orders", isParam: false }], part: "orders" },
      { field: "/query/0", label: "from", parts: [{ text: "from", isParam: true }], part: null },
      { field: "/query/1", label: "note", parts: [{ text: "a\ufffdb", isParam: false }], part: "a\u202eb" },
      { field: "/headers/accept", label: "accept", parts: [{ text: "text/html", isParam: false }], part: "text/html" },
      { field: "/headers/x-csrf-token", label: "x-csrf-token", parts: [], part: null, source: "from the page: meta “csrf-token”" },
    ]);
    expect(step?.where).toContain("data.orders as “orders”");
    expect(step?.where).toContain("[DONE]");
    expect(step?.where).toContain("90 s");
    expect(draftOf(trace, choose(), []).steps[2]?.label).toContain("stops changing");
    expect(shownStep(REQUEST)).toMatchObject({ label: "Send GET", address: [{ isParam: false }] });
  });

  it("gives the model its fields by their place, and takes a parameter for one", () => {
    const steps = JSON.parse(stepsForModel(trace, choose({ params: [FROM] }))) as object[];
    expect(steps[1]).toMatchObject({ step: 1, do: "request", method: "GET", fields: expect.arrayContaining([{ field: "/query/0", label: "from", value: "{from}" }, { field: "/path/1", label: "path", value: "orders" }]) as unknown });
    expect(JSON.stringify(steps)).not.toContain("2026-01-01");
    expect(mergeCleanup(trace, choose(), { drop: [], params: [FROM] }).params).toEqual([FROM]);
    expect(() => mergeCleanup(trace, choose(), { drop: [], params: [{ ...FROM, part: "2026" }] })).toThrow(LibraryError);
  });
});

it("says which request will ask on every run", () => {
  const send = (url: string): LibraryStep => ({ do: "request", answer: "json", extract: [], request: { method: "GET", url, headers: {}, body: null, holes: [] } });
  const trace: Trace = { steps: [{ do: "open", url: `${SHOP}/` }, send(`${SHOP}/list`), send(`${SHOP}/notes/7/delete`)], rowCells: [[], [], []], blocked: null, needsUser: false };
  expect(draftOf(trace, choose(), []).steps.map(({ asks }) => asks)).toEqual([false, false, true]);
});

describe("a click that sent a write", () => {
  const request: RequestStep = {
    do: "request", answer: "json", extract: [],
    request: { method: "POST", url: `${SHOP}/api/orders`, headers: { "content-type": "application/json", "x-csrf-token": "" }, body: { type: "json", value: { qty: "2" } }, holes: [{ at: "/headers/x-csrf-token", value: { ref: "meta", name: "csrf-token" } }] },
  };
  const target: Target = { role: "button", name: "Order", within: [], frame: SHOP };
  const qty: LibraryStep = { do: "type", target: { role: "textbox", name: "Qty", within: [], frame: SHOP }, text: "2" };
  const steps: LibraryStep[] = [{ do: "open", url: `${SHOP}/cart` }, qty, { do: "click", target }, { do: "expect", text: "Ordered" }];
  const trace: Trace = { steps, rowCells: [[], [], [], []], blocked: null, needsUser: false, writes: [null, null, { request }, null] };
  const action = { name: "Order", kind: "action", description: "" } as const;
  const asRequest = (more: Partial<SaveChoices> = {}): SaveChoices => choose({ requests: [2], drop: [3], ...more });

  it("stays a click unless the user chooses the request", () => {
    expect(entryOf(trace, choose(), action).steps[2]).toEqual(steps[2]);
    expect(draftOf(trace, choose(), []).steps[2]?.sent).toMatchObject({ chosen: false, method: "POST" });
  });

  it("is saved as the request when chosen, with the reference and no secret", () => {
    const entry = entryOf(trace, asRequest(), action);
    expect(entry).toMatchObject({ version: 2 });
    expect(entry.steps).toEqual([steps[0], qty, request]);
    const shown = draftOf(trace, asRequest(), []).steps[2];
    expect(shown).toMatchObject({ label: "Send POST", asks: true, sent: { chosen: true } });
    expect(shown?.values.find((value) => value.label === "x-csrf-token")?.source).toContain("csrf-token");
  });

  it("can have a value of the request as a parameter", () => {
    const params = [{ step: 2, field: "/body/qty", part: "2", name: "qty" }];
    expect(entryOf(trace, asRequest({ params }), action)).toMatchObject({ params: [{ name: "qty", default: "2" }] });
  });

  it("refuses a parameter in what was typed before: the request sends the recorded value", () => {
    const params = [{ step: 1, field: "text", part: "2", name: "qty" }];
    expect(() => entryOf(trace, asRequest({ params }), action)).toThrow("Step 2");
    expect(() => entryOf(trace, choose({ params }), action)).not.toThrow();
  });

  it("refuses steps after it that need the page the click changed", () => {
    expect(() => entryOf(trace, choose({ requests: [2] }), action)).toThrow("step 4");
    const reopened: Trace = { ...trace, steps: [...steps.slice(0, 3), { do: "open", url: `${SHOP}/orders` }, { do: "expect", text: "Ordered" }], rowCells: [[], [], [], [], []] };
    expect(() => entryOf(reopened, choose({ requests: [2] }), action)).not.toThrow();
  });

  it("cannot be chosen for a test, nor for a click that has no request to save", () => {
    expect(() => entryOf(trace, asRequest(), { ...action, kind: "test" })).toThrow(LibraryError);
    expect(() => entryOf(trace, choose({ requests: [1] }), action)).toThrow(LibraryError);
    const refused: Trace = { ...trace, writes: [null, null, { reason: "it sent a file or a form in parts" }, null] };
    expect(() => entryOf(refused, asRequest(), action)).toThrow(LibraryError);
    expect(draftOf(refused, choose(), []).steps[2]?.sent).toEqual({ reason: "it sent a file or a form in parts" });
  });
});
