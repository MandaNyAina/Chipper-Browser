import { describe, expect, it } from "vitest";
import { decide, ruleFor } from "./agent-policy";
import type { ActionFacts, RequestFacts } from "./agent-types";
import { fingerprint, parseRequest } from "./request";
import { hopRefusal, referenceUse } from "./request-policy";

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
    ["an address naming a purchase asks", facts({ url: `${API}/checkout` }), ask("purchase")],
    ["orders are a list on the user's own account", facts({ url: `${API}/orders` }, {}, { accounts: ["shop.example.com"] }), ALLOW],
    ["a GraphQL mutation in an address asks", facts({ url: `${API}/graphql?query=${encodeURIComponent("mutation { rename(id: 1) { id } }")}` }), ask("write")],
    ...["POST", "PUT", "PATCH", "DELETE"].map((method) => [`${method} always asks`, facts({ method }), ask("write")] as const),
    ["a write to a checkout is a purchase", facts({ method: "POST", url: `${API}/checkout` }), ask("purchase")],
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
    ["to a purchase", `${API}/checkout`, "GET", "to an address that names a purchase or a change"],
    ["to a write", `${API}/items/delete`, "GET", "to an address that names a purchase or a change"],
    ["to a mutation", `${API}/graphql?query=${encodeURIComponent("mutation{rename{id}}")}`, "GET", "to an address that names a purchase or a change"],
  ])("%s", (_name, url, method, expected) => {
    expect(refusal(url, method)).toBe(expected);
  });

  it("to the orders of the user's account goes on", () => {
    expect(refusal(`${API}/orders`, "GET", ["shop.example.com"])).toBeNull();
  });
});
