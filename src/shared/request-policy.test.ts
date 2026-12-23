import { describe, expect, it } from "vitest";
import { decide, ruleFor } from "./agent-policy";
import type { ActionFacts, RequestFacts } from "./agent-types";
import { fingerprint, parseRequest } from "./request";
import { endOfChange, hopRefusal, mayChange, referenceUse } from "./request-policy";

const PAGE = "https://shop.example.com/app";
const API = "https://shop.example.com/api";
const TOKEN = { ref: "meta", name: "csrf-token" } as const;

function facts(request: object, more: Partial<RequestFacts> = {}, rest: Partial<ActionFacts> = {}): ActionFacts {
  const spec = parseRequest({ method: "GET", url: `${API}/list`, ...request });
  return {
    kind: "request", pageUrl: PAGE, targetUrl: spec.url, element: null, key: null, visitedOrigins: ["https://shop.example.com"], taintedOrigins: [], accounts: [],
    modelFlaggedSensitive: false, total: null, totalUnknown: false, allowLoopback: false,
    request: { spec, fingerprint: fingerprint(spec), wasSeen: true, unseen: [], ...more },
    ...rest,
  };
}
const ask = (reason: string): object => ({ verdict: "ask", reason });
const ALLOW = { verdict: "allow" };
const FORBIDDEN = { verdict: "deny", reason: "forbidden-target" };
const UNSEEN = [{ at: "/headers/x-csrf-token", value: TOKEN }];
const TAINTED = { taintedOrigins: ["https://shop.example.com"], accounts: ["shop.example.com"] };

describe("a request", () => {
  it.each([
    ["a read the page was seen sending goes", facts({}), ALLOW],
    ["so does HEAD", facts({ method: "HEAD" }), ALLOW],
    ["to this computer is refused", facts({ url: "http://127.0.0.1/api" }), FORBIDDEN],
    ["to a private name is refused", facts({ url: "http://router.local/api" }), FORBIDDEN],
    ["from a page that is not a site is refused", facts({}, {}, { pageUrl: "about:blank" }), FORBIDDEN],
    ["without its page is refused", facts({}, {}, { pageUrl: null }), FORBIDDEN],
    ["without its description is refused", { ...facts({}), request: null }, FORBIDDEN],
    ["never seen asks", facts({}, { wasSeen: false }), ask("unseen-request")],
    ["new query name asks", facts({ url: `${API}/list?all=1` }, { wasSeen: false }), ask("unseen-request")],
    ["a reference never seen there asks", facts({}, { unseen: UNSEEN }), ask("unseen-reference")],
    ["a reference never seen there is told first", facts({}, { unseen: UNSEEN, wasSeen: false }), ask("unseen-reference")],
    ["to the account that was read goes", facts({}, {}, TAINTED), ALLOW],
    ["a tainted account and another origin asks even when seen", facts({ url: "https://api.example.com/list" }, {}, TAINTED), ask("leaves-account")],
    ["a tainted account's address sent from another site's page asks even when seen", facts({}, {}, { ...TAINTED, pageUrl: "https://other.example.org/" }), ask("leaves-account")],
    ["from one account that was read to another goes", facts({}, {}, { pageUrl: "https://mail.example.org/", taintedOrigins: ["https://shop.example.com", "https://mail.example.org"] }), ALLOW],
    ["within a site that is not the account read asks", facts({}, {}, { taintedOrigins: ["https://mail.example.org"] }), ask("leaves-account")],
    ["leaving an account is told before all else", facts({ url: "https://api.example.com/checkout" }, { wasSeen: false, unseen: UNSEEN }, TAINTED), ask("leaves-account")],
    ["an address naming a write asks", facts({ url: `${API}/items/delete?id=1` }), ask("write")],
    ["a read is never a purchase, whatever its address names", facts({ url: `${API}/checkout?buy=1` }), ALLOW],
    ["nor is HEAD", facts({ method: "HEAD", url: `${API}/orders/7` }), ALLOW],
    ["one never seen asks as any other", facts({ url: `${API}/orders` }, { wasSeen: false }), ask("unseen-request")],
    ["a read whose address names a purchase and a change is a change", facts({ url: `${API}/orders/7/delete` }), ask("write")],
    ["so is one that signs out", facts({ url: `${API}/logout` }), ask("write")],
    ["orders are a list on the user's own account", facts({ url: `${API}/orders` }, {}, { accounts: ["shop.example.com"] }), ALLOW],
    ["a GraphQL mutation in an address asks", facts({ url: `${API}/graphql?query=${encodeURIComponent("mutation { rename(id: 1) { id } }")}` }), ask("write")],
    ...["POST", "PUT", "PATCH", "DELETE"].map((method) => [`${method} always asks`, facts({ method }), ask("write")] as const),
    ["a write to a checkout is a purchase", facts({ method: "POST", url: `${API}/checkout` }), ask("purchase")],
    ["also on the user's own account, where orders are a list to read", facts({ method: "POST", url: `${API}/orders` }, {}, { accounts: ["shop.example.com"] }), ask("purchase")],
    ["also by its host", facts({ method: "POST", url: "https://pay.example.com/v1/x" }), ask("purchase")],
    ...([
      ["a key", { type: "json", value: { note: "a", checkout: {} } }],
      ["a key further down", { type: "json", value: { a: [{ b: { payment_method: null } }] } }],
      ["a key of a JSON kept in a text", { type: "form", fields: [["variables", '{"input":{"checkoutId":1}}']] }],
      ["a field of a form", { type: "form", fields: [["buyNow", "1"]] }],
      ["a key of a text", { type: "text", contentType: "text/plain", text: '{"payment":1}' }],
      ["a text of another kind", { type: "text", contentType: "application/xml", text: "<checkout/>" }],
      ["the name of its GraphQL operation", { type: "json", value: { query: "mutation CheckoutCreate { a }" } }],
      ["a field of its mutation", { type: "json", value: { query: "mutation { orderCreate(id: 1) { id } }" } }],
      ["a mutation in a batch", { type: "json", value: [{ query: "{ a }" }, { query: "mutation { checkoutCreate { id } }" }] }],
      ["the name of a stored operation", { type: "json", value: { operationName: "PurchaseItem", extensions: { persistedQuery: { sha256Hash: "0" } } } }],
    ] as const).map(([name, body]) => [`a write is a purchase by ${name}`, facts({ method: "POST", body }), ask("purchase")] as const),
    ...([
      ["how it is sorted", { type: "json", value: { order: "asc" } }],
      ["a value", { type: "json", value: { note: "checkout" } }],
      ["what a GraphQL query reads", { type: "json", value: { query: "query Notes { orders { id } }" } }],
    ] as const).map(([name, body]) => [`a write is no purchase by ${name}`, facts({ method: "POST", body }), ask("write")] as const),
  ] as const)("%s", (_name, given, expected) => {
    expect(decide(given)).toEqual(expected);
  });

  it("no rule covers one yet", () => {
    expect(ruleFor(facts({ method: "POST" }), "write", null)).toBeNull();
    expect(ruleFor(facts({}, { wasSeen: false }), "unseen-request", null)).toBeNull();
  });
});

describe("a reference", () => {
  const use = (more: object): string =>
    referenceUse({ ref: "meta", source: "https://shop.example.com", destination: "https://shop.example.com", wasSeen: false, isKnownSecret: false, ...more });

  it.each([
    ["seen there", { wasSeen: true }, "seen"],
    ["seen at another site", { wasSeen: true, destination: "https://other.example.org" }, "seen"],
    ["unseen, to its own site", {}, "unseen"],
    ["unseen, to a sibling subdomain", { destination: "https://api.example.com" }, "unseen"],
    ["unseen, to another site", { destination: "https://other.example.org" }, "refused"],
    ["an answer, to the origin that gave it", { ref: "answer" }, "seen"],
    ["an answer, to a sibling subdomain", { ref: "answer", destination: "https://api.example.com" }, "refused"],
    ["an answer, to another origin that got it from the page", { ref: "answer", destination: "https://api.example.com", wasSeen: true }, "refused"],
    ["an answer that is a secret of the page", { ref: "answer", isKnownSecret: true }, "unseen"],
    ["such an answer, seen there", { ref: "answer", isKnownSecret: true, wasSeen: true }, "seen"],
  ])("%s", (_name, more, expected) => {
    expect(use(more)).toBe(expected);
  });
});

describe("a redirect", () => {
  const around = { pageUrl: PAGE, accounts: [], isAllowed: (url: string) => !url.includes("127.0.0.1") };
  const refusal = (url: string, method = "GET", accounts: readonly string[] = []): string | null => hopRefusal(`${API}/list`, { method, url }, { ...around, accounts });

  it.each([
    ["on the same origin goes on", `${API}/page/2`, "GET", null],
    ["to another origin", "https://api.example.com/list", "GET", "to another site"],
    ["to the same host without encryption", "http://shop.example.com/api/list", "GET", "to another site"],
    ["to this computer", "http://127.0.0.1/", "GET", "to an address that is not allowed"],
    ["to no address", "", "GET", "to an address that is not allowed"],
    ["that would repeat a write", `${API}/list`, "POST", "and would send the change again"],
    ["to the order that was made goes on, as any read", `${API}/orders/7`, "GET", null],
    ["to a write", `${API}/items/delete`, "GET", "to an address that names a change"],
    ["to a mutation", `${API}/graphql?query=${encodeURIComponent("mutation{rename{id}}")}`, "GET", "to an address that names a change"],
  ])("%s", (_name, url, method, expected) => {
    expect(refusal(url, method)).toBe(expected);
  });

  it("to the orders of the user's account goes on", () => {
    expect(refusal(`${API}/orders`, "GET", ["shop.example.com"])).toBeNull();
  });
});

describe("how a change ended", () => {
  const whole = { status: 201, end: "closed", isCut: false } as const;

  it.each([
    ["2xx, whole", {}, false, "done"],
    ["2xx, at its marker", { end: "marker" }, false, "done"],
    ["2xx that went silent", { end: "silent" }, false, "uncertain"],
    ["2xx not ended in time", { end: "timeout" }, false, "uncertain"],
    ["2xx that was cut", { isCut: true }, false, "uncertain"],
    ["2xx with errors of GraphQL", {}, true, "uncertain"],
    ["422", { status: 422 }, false, "refused"],
    ["401, cut", { status: 401, isCut: true }, false, "refused"],
    ["408", { status: 408 }, false, "uncertain"],
    ["500", { status: 500 }, false, "uncertain"],
    ["503", { status: 503 }, false, "uncertain"],
    ["304", { status: 304 }, false, "uncertain"],
  ] as const)("%s", (_name, more, hasErrors, expected) => {
    expect(endOfChange({ ...whole, ...more }, hasErrors)).toBe(expected);
  });

  it("a read changes something only when its address says so", () => {
    const changes = (request: object): boolean => mayChange(facts(request).request?.spec ?? parseRequest(request), PAGE, []);
    expect(changes({ url: `${API}/orders` })).toBe(false);
    expect(changes({ url: `${API}/orders/7/cancel` })).toBe(true);
    expect(changes({ method: "DELETE" })).toBe(true);
  });
});
