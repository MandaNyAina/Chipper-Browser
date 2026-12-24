import { describe, expect, it } from "vitest";
import { applyCleanup, stepsThatAsk, type ParamChoice, parseChoices, parseCleanup } from "./cleanup";
import { fill, LibraryError, type LibraryStep, type Target } from "./library";

const SHOP = "https://shop.example";
const ROW: Target = { role: "button", name: "Edit", within: ["Orders"], frame: SHOP, row: "#1 {{x}} Ann" };
const STEPS: readonly LibraryStep[] = [
  { do: "open", url: `${SHOP}/orders/42?q=blue+shoes&size=m%C3%A9d#top` },
  { do: "scroll", direction: "down" },
  { do: "click", target: ROW, sensitive: true },
  { do: "type", target: { ...ROW, name: "Note" }, text: "Hi {{you}}, order 42" },
  { do: "expect", text: "Saved" },
];
const NOTHING = { drop: [], params: [], name: "n", description: "" };
const with_ = (...params: ParamChoice[]) => applyCleanup(STEPS, { ...NOTHING, params });
const param = (step: number, field: string, part: string, name = "p"): ParamChoice => ({ step, field, part, name });

describe("applyCleanup", () => {
  it("changes nothing when nothing is proposed", () => {
    expect(applyCleanup(STEPS, NOTHING)).toEqual({ steps: STEPS, params: [] });
  });

  it("removes steps, and the numbers of the others still are those of the recording", () => {
    const { steps, params } = applyCleanup(STEPS, { ...NOTHING, drop: [1, 2], params: [param(4, "text", "Saved", "result")] });
    expect(steps).toEqual([STEPS[0], STEPS[3], { do: "expect", text: "{result}" }]);
    expect(params).toEqual([{ name: "result", default: "Saved" }]);
  });

  it("turns a part of a value into a parameter, with the recorded value as default", () => {
    expect(with_(param(3, "text", "42", "order"))).toMatchObject({
      steps: [STEPS[0], STEPS[1], STEPS[2], { text: "Hi {{you}}, order {order}" }, STEPS[4]],
      params: [{ name: "order", default: "42" }],
    });
  });

  it("never splits an escaped brace", () => {
    const { steps, params } = with_(param(3, "text", "{you", "who"), param(2, "row", "x}", "row"));
    expect(steps[3]).toMatchObject({ text: "Hi {who}}}, order 42" });
    expect(steps[2]).toMatchObject({ target: { row: "#1 {{{row} Ann" } });
    expect(params).toEqual([{ name: "who", default: "{you" }, { name: "row", default: "x}" }]);
  });

  it("never replaces a part of a parameter, and refuses a value that is not there", () => {
    expect(() => with_(param(3, "text", "42", "order"), param(3, "text", "order {", "x"))).toThrow(LibraryError);
    expect(with_(param(3, "text", "42", "order"), param(3, "text", "order", "x")).steps[3]).toMatchObject({ text: "Hi {{you}}, {x} {order}" });
    expect(() => with_(param(3, "text", "Bob"))).toThrow(LibraryError);
  });

  it("run with its defaults, the result does what was recorded", () => {
    const { steps, params } = with_(
      param(0, "url", "42", "order"), param(0, "url", "blue+shoes", "query"), param(0, "url", "m%C3%A9d", "size"),
      param(2, "row", "#1 {x} Ann", "row"), param(3, "text", "42", "order"), param(4, "text", "Saved", "result"),
    );
    expect(params).toContainEqual({ name: "query", default: "blue shoes" });
    expect(params).toContainEqual({ name: "size", default: "méd" });
    const values = Object.fromEntries(params.map(({ name, default: value }) => [name, value ?? ""]));
    const same = (step: LibraryStep) => (step.do === "open" ? { ...step, url: step.url.replace("+", "%20") } : step);
    expect(steps.map((step) => fill(step, values))).toEqual(STEPS.map((step) => same(fill(step, {}))));
  });

  it("one name stands for one value", () => {
    expect(with_(param(0, "url", "42", "order"), param(3, "text", "42", "order")).params).toEqual([{ name: "order", default: "42" }]);
    expect(() => with_(param(0, "url", "42", "order"), param(4, "text", "Saved", "order"))).toThrow(LibraryError);
  });

  it("cannot change the site, or cut an address where it would mean something else", () => {
    for (const part of ["shop", "https", SHOP, "shop.example/orders", "orders/42", "q=blue", "blue+shoes&size", "3%A9", "%C3", "42?q", "shoes&"]) {
      expect(() => with_(param(0, "url", part)), part).toThrow(LibraryError);
    }
    const steps: LibraryStep[] = [{ do: "open", url: `${SHOP}/shop.example` }];
    expect(applyCleanup(steps, { ...NOTHING, params: [param(0, "url", "shop.example")] }).steps).toEqual([{ do: "open", url: `${SHOP}/{p}` }]);
  });

  it("cannot touch what is not a value", () => {
    for (const [step, field, part] of [
      [2, "name", "Edit"], [2, "role", "button"], [2, "target", "Edit"], [2, "sensitive", "true"], [2, "text", "Edit"],
      [1, "direction", "down"], [0, "do", "open"], [3, "frame", SHOP], [3, "__proto__", "x"], [4, "row", "Saved"],
    ] as const) {
      expect(() => with_(param(step, field, part)), field).toThrow(LibraryError);
    }
  });

  it("refuses steps that are not there, removed or named twice, and an empty or bad name", () => {
    for (const drop of [[5], [-1], [1.5], [1, 1]]) {
      expect(() => applyCleanup(STEPS, { ...NOTHING, drop }), String(drop)).toThrow(LibraryError);
    }
    expect(() => applyCleanup(STEPS, { ...NOTHING, drop: [4], params: [param(4, "text", "Saved")] })).toThrow(LibraryError);
    for (const bad of [param(9, "text", "Saved"), param(4, "text", ""), param(4, "text", "Saved", "a b"), param(4, "text", "Saved", "")]) {
      expect(() => with_(bad), JSON.stringify(bad)).toThrow(LibraryError);
    }
  });

  it("what is left starts by opening a page", () => {
    expect(() => applyCleanup(STEPS, { ...NOTHING, drop: [0] })).toThrow(LibraryError);
    expect(() => applyCleanup(STEPS, { ...NOTHING, drop: [0, 1, 2, 3, 4] })).toThrow(LibraryError);
  });

  it("does not change the steps it is given", () => {
    const before = structuredClone(STEPS);
    with_(param(2, "row", "Ann", "client"), param(3, "text", "42"));
    expect(STEPS).toEqual(before);
  });
});

describe("a request", () => {
  const request = (more: object = {}, extract: { path: string; as: string }[] = []): LibraryStep => ({
    do: "request", answer: "json", extract,
    request: { method: "GET", url: `${SHOP}/api/orders/42?from=2026-01-01`, headers: { "x-t": "" }, body: null, holes: [{ at: "/headers/x-t", value: { ref: "meta", name: "csrf-token" } }], ...more },
  });
  const all: LibraryStep[] = [{ do: "open", url: `${SHOP}/` }, request()];
  const apply = (steps: LibraryStep[], ...params: ParamChoice[]) => applyCleanup(steps, { drop: [], params });

  it("a whole value becomes a parameter", () => {
    const { steps, params } = apply(all, param(1, "/query/0", "2026-01-01", "from"));
    expect(params).toEqual([{ name: "from", default: "2026-01-01" }]);
    expect(steps[1]).toMatchObject({ request: { url: `${SHOP}/api/orders/42?from=`, holes: [{ at: "/headers/x-t" }, { at: "/query/0", param: "from", type: "string" }] } });
  });

  it("a part of a value cannot be a parameter", () => {
    expect(() => apply(all, param(1, "/query/0", "2026", "from"))).toThrow("whole");
  });

  it("nor can a reference, or what is not a value", () => {
    for (const field of ["/headers/x-t", "/query/7", "url", "method", "/holes/0"]) {
      expect(() => apply(all, param(1, field, "csrf-token")), field).toThrow(LibraryError);
    }
  });

  it("a step whose answer a later one sends cannot be removed alone", () => {
    const uses = request({ holes: [{ at: "/headers/x-t", value: { ref: "answer", name: "id" } }] });
    const steps = [all[0], request({}, [{ path: "id", as: "id" }]), uses] as LibraryStep[];
    expect(() => applyCleanup(steps, { drop: [1], params: [] })).toThrow("answer");
    expect(applyCleanup(steps, { drop: [1, 2], params: [] }).steps).toHaveLength(1);
  });
});

describe("stepsThatAsk, for a request", () => {
  const send = (url: string, method: "GET" | "POST" = "GET", holes: object[] = []): LibraryStep => ({ do: "request", answer: "json", extract: [], request: { method, url, headers: {}, body: null, holes } as never });
  const open: LibraryStep = { do: "open", url: `${SHOP}/` };

  it("one that names or makes a change, or that takes what was read to another site", () => {
    const steps = [open, send(`${SHOP}/api/list`), send(`${SHOP}/notes/7/delete`), send(`${SHOP}/checkout`), send(`${SHOP}/notes`, "POST"), send("https://b.example/list")];
    // To read a checkout is no purchase.
    expect(stepsThatAsk(steps, [], [])).toEqual([2, 4]);
    expect(stepsThatAsk(steps, [], ["shop.example"])).toEqual([2, 4, 5]);
  });

  it("after an answer of an account, an address elsewhere asks", () => {
    expect(stepsThatAsk([open, send("https://b.example/list"), { do: "open", url: "https://c.example/" }], [], ["b.example"])).toEqual([2]);
  });

  it("with a value that does not fit, by the rest of it", () => {
    const hole = [{ at: "/query/0", param: "n", type: "number" }];
    expect(stepsThatAsk([open, send(`${SHOP}/api/list?n=`, "GET", hole), send(`${SHOP}/notes/delete?n=`, "GET", hole)], [{ name: "n" }], [])).toEqual([2]);
  });
});

describe("parseCleanup", () => {
  const good = { drop: [1], params: [param(4, "text", "Saved")], name: "Save an order", description: "Saves it." };

  it("takes a proposal of the model as a fresh copy", () => {
    expect(parseCleanup(good)).toEqual(good);
  });

  it("refuses anything else: a step of its own, another field, another type", () => {
    for (const bad of [
      null, [], "x", {}, { ...good, steps: [{ do: "open", url: "https://evil.example/" }] }, { ...good, drop: ["1"] }, { ...good, drop: 1 },
      { ...good, params: [{ ...param(4, "text", "Saved"), default: "Sent" }] }, { ...good, params: [{ step: 4 }] }, { ...good, name: 3 },
      { ...good, name: "a\nb" }, { ...good, name: "x".repeat(201) }, { ...good, description: "x".repeat(2001) }, { ...good, drop: Array(201).fill(1) },
    ]) {
      expect(() => parseCleanup(bad), JSON.stringify(bad).slice(0, 80)).toThrow(LibraryError);
    }
  });
});

describe("parseChoices", () => {
  it("takes the choices of the user, all optional", () => {
    expect(parseChoices({})).toEqual({ drop: [], params: [], rows: [], cleared: [] });
    const all = { drop: [1], params: [param(4, "text", "Saved")], rows: [{ step: 2, column: "Order" }], cleared: ["p"] };
    expect(parseChoices(all)).toEqual(all);
    for (const bad of [{ rows: [{ step: 2 }] }, { rows: [{ step: 2, column: "Order", text: "Bob" }] }, { cleared: [1] }, { drop: null }]) {
      expect(() => parseChoices(bad), JSON.stringify(bad)).toThrow(LibraryError);
    }
  });
});

describe("stepsThatAsk", () => {
  const open = (url: string): LibraryStep => ({ do: "open", url });

  it("a value put in an address of a site not opened before, never a fixed address", () => {
    const steps = [open(`${SHOP}/`), open(`${SHOP}/a?x={v}`), open(`${SHOP}/{v}`), open("https://b.example/?q=1"), open("https://c.example/?x={v}"), open("https://d.example/a")];
    expect(stepsThatAsk(steps, [{ name: "v" }], [])).toEqual([4]);
  });

  it("an address outside an account that was opened", () => {
    expect(stepsThatAsk([open(`${SHOP}/`), open("https://b.example/")], [], ["shop.example"])).toEqual([1]);
  });

  it("a value without default, or one that cannot be put in an address, still asks", () => {
    expect(stepsThatAsk([open(`${SHOP}/{v}`)], [{ name: "v", default: ".." }], [])).toEqual([0]);
  });
});

it("parseChoices takes the clicks to save as their request", () => {
  expect(parseChoices({ requests: [2] })).toMatchObject({ requests: [2] });
  expect(() => parseChoices({ requests: [-1] })).toThrow(LibraryError);
});
