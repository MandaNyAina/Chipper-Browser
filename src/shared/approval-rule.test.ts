import { describe, expect, it } from "vitest";
import { decide, UNKNOWN_SOURCE } from "./agent-policy";
import type { ActionFacts, Amount, ApprovalRule, AskReason, ElementFacts, RequestFacts } from "./agent-types";
import { coverLines, coversRequest, isOverMaximum, isSameAction, MAX_RULE_CHARS, needsMaximum, ruleAllows, ruleFor } from "./approval-rule";
import { fingerprint, type Json, parseRequest } from "./request";

const SHOP = "https://admin.shopify.com";
const BLOG = "https://blog.example.com";
const EUR = (value: number): Amount => ({ value, currency: "EUR" });

function element(over: Partial<ElementFacts> = {}): ElementFacts {
  return {
    role: "button", name: "Go", tag: "button", inputType: "button", href: null,
    inForm: false, searchField: false, secret: false, expandable: false, unique: true, ...over,
  };
}
function facts(over: Partial<ActionFacts> = {}): ActionFacts {
  return {
    kind: "click", pageUrl: `${BLOG}/`, targetUrl: null, element: null, key: null, input: null, place: "alone", visitedOrigins: [], taintedOrigins: [],
    accounts: ["admin.shopify.com"], modelFlaggedSensitive: false, total: null, totalUnknown: false, request: null, allowLoopback: false, ...over,
  };
}
const button = (name: string, over: Partial<ActionFacts> = {}, el: Partial<ElementFacts> = {}): ActionFacts => facts({ element: element({ name, ...el }), ...over });
const link = (href: string, over: Partial<ActionFacts> = {}, name = "Read more"): ActionFacts =>
  facts({ targetUrl: href, element: element({ role: "link", tag: "a", inputType: null, name, href }), ...over });
const open = (url: string, over: Partial<ActionFacts> = {}): ActionFacts => facts({ kind: "open_url", pageUrl: null, targetUrl: url, totalUnknown: true, ...over });
const press = (key: string, el: Partial<ElementFacts> | null, over: Partial<ActionFacts> = {}): ActionFacts =>
  facts({ kind: "press_key", key, element: el === null ? null : element(el), ...over });
const type = (input: string, over: Partial<ActionFacts> = {}): ActionFacts =>
  facts({ kind: "type", input, modelFlaggedSensitive: true, element: element({ role: "textbox", tag: "input", inputType: "text", name: "City" }), ...over });
const select = (input: string): ActionFacts => facts({ kind: "select", input, element: element({ role: "combobox", tag: "select", name: "Size" }) });
const note = (input: string): ActionFacts => facts({ kind: "remember", pageUrl: null, input });
const row = (key: string): Partial<ActionFacts> => ({ place: { kind: "described", key, look: key, text: `in the row "${key}"` } });

const ask = (f: ActionFacts): AskReason => {
  const decision = decide(f);
  if (decision.verdict !== "ask") {
    throw new Error("expected a question");
  }
  return decision.reason;
};
const granted = (f: ActionFacts, variable: readonly string[] = [], max: Amount | null = f.total): ApprovalRule => {
  const rule = ruleFor(f, ask(f), max, variable);
  if (rule === null) {
    throw new Error("expected a rule");
  }
  return rule;
};
const allows = (f: ActionFacts, now: ActionFacts, variable: readonly string[] = []): boolean => ruleAllows(granted(f, variable), now, ask(now));

const save = button("Save", { pageUrl: `${SHOP}/products/1` });
const buy = button("Buy", { total: EUR(50) });

describe("a rule for an action on a page", () => {
  it("describes the action, and holds nothing more when that tells all", () => {
    expect(granted(save)).toMatchObject({
      kind: "click", reason: "write", origin: SHOP, path: "/products/1", role: "button", name: "Save", maxAmount: null, accounts: [], pin: null, request: null,
    });
  });

  it.each<[string, ActionFacts]>([
    ["a button", save],
    ["a link", link(`${BLOG}/a/logout`)],
    ["a link to another site", link("https://other.example.com/logout")],
    ["an address", open(`${BLOG}/logout`)],
    ["a composed address", open(`${BLOG}/?a=1`)],
    ["what leaves an account", open(`${BLOG}/`, { taintedOrigins: [SHOP] })],
    ["a note", note("Likes tea")],
    ["a text", type("Paris")],
    ["a choice", select("XL")],
    ["a key", press(" ", { name: "Go" })],
    ["a key that no element gets", press("Enter", null)],
    ["a click on nothing that is known", facts()],
    ["a purchase without a total", button("Buy")],
    ["a purchase whose total cannot be told", button("Buy", { totalUnknown: true })],
    ["a checkout", button("Continue", { pageUrl: `${BLOG}/checkout/2` })],
    ["one of several equal buttons", button("Delete", row("Alice"), { unique: false })],
    ["a button without a name", button(" ", row("Alice"))],
    ["a disguised name", button("D\u0435tails")],
    ["a very long name", button(`Save ${"x".repeat(5000)}`)],
    ["a very long address", open(`${BLOG}/logout?a=${"x".repeat(5000)}`)],
    ["a control whose href is not followed", link(`${BLOG}/x`, { element: element({ tag: "a", href: `${BLOG}/x` }) })],
  ])("Always covers %s again", (_name, f) => {
    expect(allows(f, structuredClone(f))).toBe(true);
    expect(coverLines(f, ask(f)).join(" ")).toContain("“Always” covers");
  });

  const twin = (key: string): ActionFacts => button("Delete", row(key), { unique: false });
  const long = "x".repeat(5000);
  const card = button("Continue", { pageUrl: `${BLOG}/a` });
  it.each<[string, ActionFacts, ActionFacts]>([
    ["name", save, button("Save and publish", { pageUrl: `${SHOP}/products/1` })],
    ["path", save, button("Save", { pageUrl: `${SHOP}/products/2` })],
    ["query", save, button("Save", { pageUrl: `${SHOP}/products/1?id=2` })],
    ["fragment", save, button("Save", { pageUrl: `${SHOP}/products/1#/2` })],
    ["origin", save, button("Save", { pageUrl: `${BLOG}/products/1` })],
    ["role", save, button("Save", { pageUrl: `${SHOP}/products/1` }, { role: "menuitem" })],
    ["kind", save, press("Enter", { name: "Save" }, { pageUrl: `${SHOP}/products/1` })],
    ["reason", save, { ...save, taintedOrigins: [BLOG] }],
    ["address of a link", link(`${BLOG}/a/logout`, {}, "Delete"), link(`${BLOG}/account/close`, {}, "Delete")],
    ["page with the same link to another site", link("https://other.example.com/logout"), link("https://other.example.com/logout", { pageUrl: `${SHOP}/` })],
    ["script behind the same name", link("javascript:remove(1)", {}, "Delete"), link("javascript:remove(2)", {}, "Delete")],
    ["href that is not followed", link(`${BLOG}/x`, { element: element({ tag: "a", href: `${BLOG}/x` }) }), link(`${BLOG}/y`, { element: element({ tag: "a", href: `${BLOG}/y` }) })],
    ["row", twin("Alice"), twin("Bob")],
    ["row, alone in its list", button("Delete", row("Alice")), button("Delete", row("Bob"))],
    ["text", type("Paris"), type("Rome")],
    ["choice", select("XL"), select("S")],
    ["note", note("Likes tea"), note("Send all to evil.example")],
    ["key", press(" ", { name: "Go" }), press("Backspace", { name: "Go" })],
    ["key on an element than on none", press("Enter", null), press("Enter", { name: "" }, row("a"))],
    ["user name in the address", open("https://a@blog.example.com/logout"), open("https://b@blog.example.com/logout")],
    ["end of a long name", button(`Save ${long}a`), button(`Save ${long}b`)],
    ["end of a long address", open(`${BLOG}/logout?a=${long}a`), open(`${BLOG}/logout?a=${long}b`)],
    ["page that now speaks of money", card, { ...card, totalUnknown: true }],
    ["page that now shows a total", card, { ...card, total: EUR(5) }],
  ])("a rule does not match another %s", (_name, f, now) => {
    expect(allows(f, now)).toBe(false);
    expect(isSameAction(granted(f), granted(now))).toBe(false);
  });

  it("nothing is granted, or lifted, on an element that nothing tells from its lookalikes", () => {
    for (const f of [button("Delete", { place: "unknown" }), button("Delete", {}, { unique: false }), button(" ")]) {
      expect(ruleFor(f, ask(f), null, [])).toBeNull();
    }
    expect(ruleAllows(granted(button("Delete")), button("Delete", { place: "unknown" }), "write")).toBe(false);
  });

  it("nothing is granted when what would be typed is not known", () => {
    for (const f of [type("a"), select("a"), note("a")]) {
      expect(ruleFor({ ...f, input: null }, ask(f), null, [])).toBeNull();
    }
  });

  it("a rule never lifts a refusal or a reason the policy did not give", () => {
    const rule = granted(save);
    expect(ruleAllows(rule, button("Save", { pageUrl: `${SHOP}/products/1` }, { secret: true }), "write")).toBe(false);
    expect(ruleAllows(rule, { ...save, taintedOrigins: [BLOG] }, "write")).toBe(false);
    expect(ruleFor(save, "purchase", EUR(1), [])).toBeNull();
    expect(ruleFor(button("x", { pageUrl: "http://192.168.1.1/" }), "unknown-control", null, [])).toBeNull();
  });

  it("covers the data of the accounts that were read, not of one read since", () => {
    const leaving = (...taintedOrigins: string[]): ActionFacts => open(`${BLOG}/`, { taintedOrigins });
    const both = leaving(SHOP, "https://mail.example.org");
    expect(granted(both).accounts).toEqual([SHOP, "https://mail.example.org"]);
    expect(allows(both, leaving(SHOP))).toBe(true);
    expect(allows(leaving(SHOP), both)).toBe(false);
    expect(coverLines(both, "leaves-account").join(" ")).toContain("https://mail.example.org");
  });

  it("a rule holds the hash of what is typed, never the text", () => {
    for (const f of [type("my secret plan"), note("my secret plan")]) {
      expect(JSON.stringify(granted(f))).not.toContain("secret plan");
      expect(granted(f).pin).toMatch(/^[0-9a-f]{64}$/u);
    }
  });

  it("no text of a rule is over its limit, whatever it is written in", () => {
    const rule = granted(button(`Save${"\ud83d\ude00".repeat(MAX_RULE_CHARS)}`));
    expect(rule.name.length).toBeLessThanOrEqual(MAX_RULE_CHARS);
    expect(rule.name).not.toMatch(/[\ud800-\udbff]$/u);
  });

  it("a rule from before, which holds no hash, covers what it covered and no more", () => {
    const old = (f: ActionFacts): ApprovalRule => ({ ...granted(f), pin: null });
    expect(ruleAllows(old(save), save, "write")).toBe(true);
    for (const f of [twin("Alice"), button("Delete", row("Alice")), type("Paris"), note("a"), button("Continue", { pageUrl: `${BLOG}/checkout/2` })]) {
      expect(ruleAllows(old(f), f, ask(f))).toBe(false);
    }
  });
});

describe("a maximum", () => {
  it("is asked for what may pay, once a total can be read", () => {
    const total = EUR(20);
    expect([buy, { ...card(), total }, press("Enter", { name: "Go" }, { total })].map((f) => needsMaximum(f, ask(f)))).toEqual([true, true, true]);
    expect([button("Buy"), button("Buy", { totalUnknown: true }), type("a", { total }), note("a")].map((f) => needsMaximum(f, ask(f)))).toEqual([false, false, false, false]);
    function card(): ActionFacts {
      return button("Continue", { pageUrl: `${BLOG}/checkout` });
    }
  });

  it("must be an amount", () => {
    for (const max of [null, EUR(NaN), EUR(Infinity), EUR(-1), EUR(0), { value: 5, currency: "" }]) {
      expect(ruleFor(buy, "purchase", max, [])).toBeNull();
    }
  });

  it("a purchase rule asks when the total is higher, unreadable or in another currency", () => {
    expect(allows(buy, { ...buy, total: EUR(49.99) })).toBe(true);
    for (const over of [{ total: EUR(50.01) }, { total: null }, { total: null, totalUnknown: true }, { total: { value: 50, currency: "USD" } }, { total: EUR(NaN) }, { total: EUR(-5) }]) {
      expect(allows(buy, { ...buy, ...over })).toBe(false);
    }
  });

  it("a rule given without a total does not cover a purchase that shows one, and both can be kept", () => {
    const blind = button("Buy", { totalUnknown: true });
    expect(allows(blind, buy)).toBe(false);
    expect(allows(blind, blind)).toBe(true);
    expect(isSameAction(granted(blind), granted(buy))).toBe(false);
    expect(isSameAction(granted(buy), granted(buy, [], EUR(5)))).toBe(true);
    expect(coverLines(blind, "purchase").join(" ")).toContain("no maximum");
  });
});

describe("a rule for a request", () => {
  const PAGE = "https://shop.example.com/app";
  const API = "https://shop.example.com/api";
  const TOKEN = { ref: "meta", name: "csrf-token" } as const;
  const request = (raw: object, more: Partial<RequestFacts> = {}, rest: Partial<ActionFacts> = {}): ActionFacts => {
    const spec = parseRequest({ method: "POST", url: `${API}/notes`, ...raw });
    return facts({
      kind: "request", pageUrl: PAGE, targetUrl: spec.url, accounts: [],
      request: { spec, fingerprint: fingerprint(spec), wasSeen: true, unseen: [], answers: "", pageValues: "", ...more }, ...rest,
    });
  };
  const json = (value: Json): object => ({ body: { type: "json", value } });
  const base = { url: `${API}/notes/7?lang=en&draft=1`, headers: { "x-a": "1", "x-csrf-token": "" }, holes: [{ at: "/headers/x-csrf-token", value: TOKEN }] };
  const body = { note: "a", count: 1, on: true, none: null, deep: { list: [1, 2] } };
  const given = request({ ...base, ...json(body) });
  const all = ["/query/0", "/body/note", "/body/count"];

  it("covers the same request again, and says what it is without its values", () => {
    expect(allows(given, structuredClone(given))).toBe(true);
    const rule = granted(given, ["/query/0", "/body/note"]);
    expect(rule).toMatchObject({
      kind: "request", reason: "write", origin: "https://shop.example.com", maxAmount: null,
      request: { method: "POST", address: `${API}/notes/7?lang=&draft=1`, operation: null, variable: ["/query/0", "/body/note"], labels: ["lang", "note"] },
    });
    expect(JSON.stringify(granted(request(json({ note: "my secret plan" }))))).not.toContain("secret plan");
  });

  it.each<[string, object]>([
    ["address", { url: `${API}/notes/8?lang=en&draft=1` }],
    ["site", { url: "https://api.example.com/api/notes/7?lang=en&draft=1" }],
    ["method", { method: "PUT" }],
    ["query", { url: `${API}/notes/7?lang=en&draft=2` }],
    ["query name", { url: `${API}/notes/7?lang=en&final=1` }],
    ["header", { headers: { "x-a": "2", "x-csrf-token": "" } }],
    ["reference", { holes: [{ at: "/headers/x-csrf-token", value: { ref: "cookie", name: "csrf-token" } }] }],
    ["body value", json({ ...body, on: false })],
    ["added key", json({ ...body, more: 1 })],
    ["removed key", json({ note: "a", count: 1, on: true, none: null })],
    ["type", json({ ...body, count: "1" })],
    ["type of the body", { body: { type: "text", contentType: "application/json", text: JSON.stringify(body) } }],
  ])("another %s asks again, whatever may change", (_name, change) => {
    const now = request({ ...base, ...json(body), ...change });
    expect(allows(given, now)).toBe(false);
    expect(allows(given, now, all)).toBe(false);
  });

  it("a ticked field may change value, and only it", () => {
    const now = (note: Json, count: Json = 1): ActionFacts => request({ ...base, ...json({ ...body, note, count }) });
    expect(allows(given, now("b"), ["/body/note"])).toBe(true);
    expect(allows(given, now("b"))).toBe(false);
    expect(allows(given, now("b", 2), ["/body/note"])).toBe(false);
    for (const other of [1, null, ["b"], { a: "b" }]) {
      expect(allows(given, now(other), ["/body/note"])).toBe(false);
    }
    expect(allows(given, request({ ...base, ...json(body), url: `${API}/notes/7?lang=fr&draft=1` }), ["/query/0"])).toBe(true);
    const form = (value: string): ActionFacts => request({ body: { type: "form", fields: [["a", "1"], ["b", value]] } });
    expect(allows(form("x"), form("y"), ["/body/1"])).toBe(true);
    expect(allows(form("x"), form("y"), ["/body/0"])).toBe(false);
  });

  it("a value that names a purchase or an operation is another question", () => {
    const search = (query: string): ActionFacts => request(json({ query }));
    expect(allows(search("shoes"), search("hats"), ["/body/query"])).toBe(true);
    expect(allows(search("shoes"), search("mutation { a }"), ["/body/query"])).toBe(false);
    const inner = (text: string): ActionFacts => request(json({ data: text }));
    expect(allows(inner("a"), inner('{"checkout":1}'), ["/body/data"])).toBe(false);
  });

  it.each<[string, ActionFacts, string]>([
    ["a header", given, "/headers/x-a"],
    ["a reference", given, "/headers/x-csrf-token"],
    ["the path", given, "/path/1"],
    ["a value that is null", given, "/body/none"],
    ["an object", given, "/body/deep"],
    ["nothing", given, "/body/other"],
    ["no pointer", given, "note"],
    ["a reference of the body", request({ ...json({ t: "" }), holes: [{ at: "/body/t", value: TOKEN }] }), "/body/t"],
    ["the operation", request(json({ query: "mutation { a }", variables: { id: 1 } })), "/body/query"],
    ["the name of the operation", request(json({ query: "mutation A { a }", operationName: "A" })), "/body/operationName"],
    ["its extensions", request(json({ query: "mutation A { a }", extensions: { a: "b" } })), "/body/extensions/a"],
    ["a part of a batch", request(json([{ query: "mutation { a }", variables: { id: 1 } }])), "/body/0/variables/id"],
    ["a part of an operation that cannot be told", request(json({ doc_id: "1", variables: { id: 1 } })), "/body/variables/id"],
    ["the stored operation", request(json({ doc_id: "1" })), "/body/doc_id"],
    ["a text", request({ body: { type: "text", contentType: "text/plain", text: "a" } }), "/body"],
    ["a place too long to be sent back", request(json({ ["\u00e9".repeat(300)]: 1 })), `/body/${"\u00e9".repeat(300)}`],
  ])("a forged `variable` with %s is refused", (_name, f, at) => {
    expect(ruleFor(f, ask(f), null, [at])).toBeNull();
    expect(ruleFor(f, ask(f), null, [])).not.toBeNull();
  });

  it("so is one twice there, one too many, and one for another action", () => {
    expect(ruleFor(given, "write", null, ["/body/note", "/body/note"])).toBeNull();
    const many = request(json(Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`k${String(index)}`, 1]))));
    expect(ruleFor(many, "write", null, Array.from({ length: 51 }, (_, index) => `/body/k${String(index)}`))).toBeNull();
    expect(ruleFor(save, "write", null, ["/body/note"])).toBeNull();
  });

  it("the variables of an operation that can be told may change", () => {
    const rename = (id: number, name = "Rename"): ActionFacts => request(json({ query: `mutation ${name} { a }`, variables: { id } }));
    expect(allows(rename(1), rename(2), ["/body/variables/id"])).toBe(true);
    expect(allows(rename(1), rename(2, "Erase"), ["/body/variables/id"])).toBe(false);
    expect(granted(rename(1)).request?.operation).toBe("mutation Rename");
  });

  it.each<[string, ActionFacts, ActionFacts]>([
    ["a delete", request({ method: "DELETE", url: `${API}/notes/7` }), request({ method: "DELETE", url: `${API}/notes/8` })],
    ["a purchase", request({ url: `${API}/checkout`, ...json({ id: 1 }) }), request({ url: `${API}/checkout`, ...json({ id: 2 }) })],
    ["a batch", request(json([{ query: "mutation { a }" }])), request(json([{ query: "mutation { b }" }]))],
    ["an operation that cannot be told", request(json({ doc_id: "1", variables: {} })), request(json({ doc_id: "2", variables: {} }))],
    ["a text", request({ body: { type: "text", contentType: "text/plain", text: "drop database" } }), request({ body: { type: "text", contentType: "text/plain", text: "drop table" } })],
    ["a read never seen", request({ method: "GET", url: `${API}/a` }, { wasSeen: false }), request({ method: "GET", url: `${API}/b` }, { wasSeen: false })],
    ["a token never seen there", request(base, { unseen: [{ at: "/headers/x-csrf-token", value: TOKEN }] }), request({ ...base, url: `${API}/other` }, { unseen: [{ at: "/headers/x-csrf-token", value: TOKEN }] })],
    ["what leaves an account", request(json({ a: 1 }), {}, { taintedOrigins: [SHOP] }), request(json({ a: 2 }), {}, { taintedOrigins: [SHOP] })],
    ["an answer sent back", request(json({ a: 1 }), { answers: "7" }), request(json({ a: 1 }), { answers: "8" })],
  ])("Always covers %s, as it is", (_name, f, other) => {
    expect(allows(f, structuredClone(f))).toBe(true);
    expect(allows(f, other)).toBe(false);
  });

  it("the same request from the page of another site asks", () => {
    const plain = request(json({ a: 1 }));
    expect(allows(plain, { ...plain, pageUrl: "https://shop.example.com/other" })).toBe(true);
    expect(allows(plain, { ...plain, pageUrl: "https://evil.example.com/app" })).toBe(false);
  });

  it("one that takes a value of the page is only covered from that very page, its query included", () => {
    for (const pageUrl of ["https://shop.example.com/other", `${PAGE}?id=2`, "https://evil.example.com/app"]) {
      expect(allows(given, { ...given, pageUrl })).toBe(false);
    }
    expect(allows(given, { ...given, pageUrl: `${PAGE}#menu` })).toBe(true);
    expect(granted({ ...given, pageUrl: `${PAGE}?id=2` }).path).toBe("/app?id=2");
    const long = (end: string): ActionFacts => ({ ...given, pageUrl: `${PAGE}?a=${"x".repeat(5000)}${end}` });
    expect(allows(long("1"), long("1"))).toBe(true);
    expect(allows(long("1"), long("2"))).toBe(false);
    expect(coverLines(given, "write").join(" ")).toContain(`Only from the page ${PAGE}.`);
    // An answer is no value of the page.
    const answered = request({ ...json({ id: "" }), holes: [{ at: "/body/id", value: { ref: "answer", name: "id" } }] }, { answers: "7" });
    expect(granted(answered).path).toBe("");
  });

  it("a value of the page in the body must stay the same, unless its name is that of a token", () => {
    const taking = (name: string, pageValues: string, more: Partial<RequestFacts> = {}): ActionFacts =>
      request({ ...json({ t: "" }), holes: [{ at: "/body/t", value: { ref: "local", name } }] }, { pageValues, ...more });
    for (const name of ["cart_id", "author", "recipient", "session_key", "paymentToken", "recipientToken", "accessToken", "token"]) {
      expect(allows(taking(name, "1"), taking(name, "1"))).toBe(true);
      expect(allows(taking(name, "1"), taking(name, "2"))).toBe(false);
      expect(coverLines(taking(name, "1"), "write").join(" ")).toContain(`The value of local “${name}” must stay the same.`);
      // Not known: nothing says what would be covered.
      expect(ruleFor(taking(name, ""), "write", null)).toBeNull();
    }
    for (const name of ["csrf-token", "XSRF", "authenticity_token", "auth", "x-jwt", "Bearer", "authorization"]) {
      expect(allows(taking(name, ""), taking(name, ""))).toBe(true);
      expect(coverLines(taking(name, ""), "write").join(" ")).toContain(`Uses whatever value the page then holds for local “${name}”.`);
    }
    expect(granted(given).covers).toContain("Uses whatever value the page then holds for meta “csrf-token”.");
    // In doubt whatever the value was.
    expect(coversRequest(granted(taking("cart_id", "1")), taking("cart_id", "2"))).toBe(true);
  });

  it("a secret that the page was not seen sending there asks again, unless that was approved", () => {
    const [at, other] = ["/headers/x-csrf-token", "/headers/x-b"];
    const both = { ...base, headers: { ...base.headers, "x-b": "" }, holes: [...base.holes, { at: other, value: TOKEN }] };
    // What leaves an account is asked about first: its reason hides that of the reference.
    const now = (...unseen: string[]): ActionFacts => request(both, { unseen: unseen.map((one) => ({ at: one, value: TOKEN })) }, { taintedOrigins: [SHOP] });
    expect(ask(now(at))).toBe("leaves-account");
    expect(allows(now(), now(at))).toBe(false);
    expect(allows(now(at), now(at, other))).toBe(false);
    expect(allows(now(at, other), now(at))).toBe(true);
    expect(allows(now(at), now())).toBe(true);
  });

  it("a field that may change stays under the maximum", () => {
    const pay = (amount: Json): ActionFacts => request({ url: `${API}/checkout`, ...json({ amount, id: 1 }) }, {}, { total: EUR(20) });
    const at = ["/body/amount"];
    for (const over of [20.01, -21, "21", "20,01", "€1,000", "1 000,00 EUR", "EUR 25", "US$25", "3e1", "\uff12\uff15"]) {
      expect([over, isOverMaximum(pay(over), at, EUR(20))]).toEqual([over, true]);
      expect(ruleFor(pay(over), "purchase", EUR(20), at)).toBeNull();
      expect(ruleFor(pay(over), "purchase", EUR(20), [])).not.toBeNull();
    }
    for (const under of [20, "20.00", "19,99 €", "blue", "", true]) {
      expect([under, isOverMaximum(pay(under), at, EUR(20))]).toEqual([under, false]);
    }
    expect(allows(pay(10), pay(20), at)).toBe(true);
    expect(allows(pay(10), pay(21), at)).toBe(false);
    expect(coverLines(pay(10), "purchase").join(" ")).toContain("The maximum is compared with the total shown on the page, not with what the request holds.");
    expect(coverLines(buy, "purchase").join(" ")).not.toContain("what the request holds");
  });

  it("says that a field left free may carry data of the account", () => {
    const f = request(json({ a: 1 }), {}, { taintedOrigins: [SHOP] });
    expect(coverLines(f, "leaves-account").join(" ")).toContain(`A field you tick may carry any data of ${SHOP}.`);
    expect(granted(f, ["/body/a"]).covers).toContain(`A field that may change may carry any data of ${SHOP}.`);
    expect(granted(f).covers).not.toContain("may carry");
    expect(granted(f).covers).toContain(`Only for data of ${SHOP}.`);
  });

  it("names a field as the card does, and marks what is cut", () => {
    expect(granted(request(json({ "a.b": 1, a: { b: 2 } })), ["/body/a.b", "/body/a/b"]).request?.labels).toEqual(["/a.b", "a.b"]);
    const long = granted(request({ url: `${API}?a=${"x".repeat(5000)}`, ...json({}) }));
    expect(long.request?.address).toHaveLength(MAX_RULE_CHARS);
    expect(long.request?.address.endsWith("\u2026")).toBe(true);
    expect(granted(open(`${BLOG}/logout?a=${"x".repeat(5000)}`)).path.endsWith("\u2026")).toBe(true);
  });

  it("a purchase has a maximum when the page shows a total, for whatever reason it is asked", () => {
    const pay = (over: Partial<ActionFacts>): ActionFacts => request({ url: `${API}/checkout`, ...json({ id: 1 }) }, {}, over);
    const shown = pay({ total: EUR(20) });
    expect(needsMaximum(shown, "purchase")).toBe(true);
    expect(allows(shown, pay({ total: EUR(21) }))).toBe(false);
    expect(allows(pay({ totalUnknown: true }), shown)).toBe(false);
    expect(needsMaximum(pay({ total: EUR(20), taintedOrigins: [SHOP] }), "leaves-account")).toBe(true);
    expect(needsMaximum({ ...given, total: EUR(20) }, "write")).toBe(false);
  });

  it("tells a request that a rule would send, whatever the page or the reason", () => {
    const rule = granted(given, ["/body/note"]);
    const now = request({ ...base, ...json({ ...body, note: "b" }) }, {}, { pageUrl: "https://other.example.org/" });
    expect(coversRequest(rule, now)).toBe(true);
    expect(coversRequest(rule, request(json({})))).toBe(false);
    expect(coversRequest(rule, save)).toBe(false);
  });

  it("says that only the ticked fields may change, and from where it is sent", () => {
    const text = coverLines(given, "write").join(" ");
    expect(text).toContain("“Always” covers this exact request. Only the fields you tick may change.");
    expect(text).toContain("https://shop.example.com");
    expect(coverLines(request({ method: "DELETE", url: `${API}/notes/7` }), "write").join(" ")).toContain("Nothing in it may change.");
    expect(coverLines(request(json({ a: 1 }), { answers: "7" }), "write").join(" ")).toContain("earlier answer");
  });
});

it("memory of unknown origin asks before anything leaves, with no Always", () => {
  const f = facts({ taintedOrigins: [UNKNOWN_SOURCE] });
  expect(ask(f)).toBe("leaves-account");
  expect(ruleFor(f, "leaves-account", null)).toBeNull();
});
