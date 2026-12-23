import { describe, expect, it } from "vitest";
import {
  addressParts,
  answerTypeOf,
  asksPassword,
  hasGraphqlErrors,
  extract,
  fieldsOf,
  fillRequest,
  fingerprint,
  isSignInAddress,
  type Json,
  MAX_BODY_BYTES,
  operationOf,
  parseRequest,
  resolveRequest,
  sentPlace,
  RequestError,
  type RequestSpec,
  withParam,
} from "./request";

const SITE = "https://shop.example";
const GET = { method: "GET", url: `${SITE}/api/orders?from=2026-01-01`, headers: {}, body: null, holes: [] };
const POST = { ...GET, method: "POST", url: `${SITE}/api/orders` };
const json = (value: unknown): object => ({ ...POST, body: { type: "json", value } });
const meta = { ref: "meta", name: "csrf-token" };

function nested(depth: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < depth; level++) {
    value = [value];
  }
  return value;
}

/** The message of the refusal. */
function refusal(raw: unknown): string {
  try {
    parseRequest(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(RequestError);
    return (error as Error).message;
  }
  throw new Error("it was accepted");
}

describe("parseRequest", () => {
  it.each([
    ["no body", GET],
    ["json", { ...json({ a: [1, "x", true, null, {}], "a/b~c": "" }), headers: { accept: "*/*" }, holes: [{ at: "/body/a~1b~0c", value: meta }] }],
    ["form", { ...POST, body: { type: "form", fields: [["a", "1"], ["a", ""]] }, holes: [{ at: "/body/1", param: "x", type: "string" }] }],
    ["text", { ...POST, body: { type: "text", contentType: "text/plain", text: "é\n" } }],
    ["a text that is a hole", { ...POST, body: { type: "text", contentType: "text/plain", text: "" }, holes: [{ at: "/body", param: "x", type: "string" }] }],
  ])("round trip: %s", (_name, raw) => {
    expect(parseRequest(raw)).toEqual(raw);
    expect(parseRequest(JSON.parse(JSON.stringify(parseRequest(raw))))).toEqual(raw);
  });

  it("writes the address and the header names in one way", () => {
    const spec = parseRequest({ method: "GET", url: "HTTPS://Shop.example:443/a/../b", headers: { "X-Token": "" }, holes: [{ at: "/headers/X-Token", value: { ref: "header", name: "X-Token" } }] });
    expect(spec).toEqual({
      method: "GET",
      url: `${SITE}/b`,
      headers: { "x-token": "" },
      body: null,
      holes: [{ at: "/headers/x-token", value: { ref: "header", name: "x-token" } }],
    });
  });

  it.each([
    "cookie", "Cookie", "set-cookie", "host", "origin", "referer", "content-length", "connection", "sec-fetch-site", "proxy-authorization",
    "x-http-method-override", "x-http-method", "x-method-override", "x-original-url", "x-rewrite-url", "x-forwarded-host", "X_HTTP_Method_Override", "transfer-encoding", "authorization", "__proto__", "a b", "",
  ])("refuses the header %j", (name) => {
    refusal({ ...GET, headers: Object.fromEntries([[name, "SECRET"]]) });
  });

  it.each([
    ["_method in a query", { ...POST, url: `${SITE}/a?_method=DELETE` }],
    ["_method, encoded", { ...POST, url: `${SITE}/a?%5Fmethod=DELETE` }],
    ["_method after a semicolon", { ...POST, url: `${SITE}/a?a=1;_method=DELETE` }],
    ["two types in one header", { ...json({}), headers: { "content-type": "application/x-www-form-urlencoded, application/json" } }],
    ["two types, the other way", { ...json({}), headers: { "content-type": "application/json; a=b, application/x-www-form-urlencoded" } }],
    ["a type with something after it", { ...json({}), headers: { "content-type": "application/x-www-form-urlencoded x" } }],
    ["a bad type without a body", { ...GET, headers: { "content-type": "json" } }],
    ["a parameter as the method, in JSON", { ...json({ _method: "" }), holes: [{ at: "/body/_method", param: "x", type: "string" }] }],
    ["a parameter as the method, in a form", { ...POST, body: { type: "form", fields: [["_method", ""]] }, holes: [{ at: "/body/0", param: "x", type: "string" }] }],
    ["a reference as the method", { ...json({ _method: "" }), holes: [{ at: "/body/_method", value: meta }] }],
    ["a parameter as the operation", { ...json({ query: "", variables: {} }), holes: [{ at: "/body/query", param: "x", type: "string" }] }],
    ["a parameter as the operation, in a form", { ...POST, body: { type: "form", fields: [["query", ""], ["operationName", "A"]] }, holes: [{ at: "/body/0", param: "x", type: "string" }] }],
    ["a parameter as the operation, in a batch", { ...json([{ query: "" }]), holes: [{ at: "/body/0/query", param: "x", type: "string" }] }],
    ["a parameter as the operation, at a GraphQL path", { ...json({ query: "" }), url: `${SITE}/graphql`, holes: [{ at: "/body/query", param: "x", type: "string" }] }],
    ["a parameter as the operation, in the address", { ...GET, url: `${SITE}/graphql?query=`, holes: [{ at: "/query/0", param: "x", type: "string" }] }],
    ["a parameter as the operation's name", { ...json({ query: "{ a }", operationName: "" }), holes: [{ at: "/body/operationName", param: "x", type: "string" }] }],
    ["a parameter as the operation's hash", { ...json({ extensions: { hash: "" } }), holes: [{ at: "/body/extensions/hash", param: "x", type: "string" }] }],
    ["a body on GET", { ...GET, body: { type: "json", value: {} } }],
    ["a body on HEAD", { ...GET, method: "HEAD", body: { type: "json", value: {} } }],
    ["a reference in the query", { ...GET, url: `${SITE}/a?t=`, holes: [{ at: "/query/0", value: meta }] }],
    ["a reference in the path", { ...GET, url: `${SITE}/a/`, holes: [{ at: "/path/1", value: meta }] }],
    ["a user in the address", { ...GET, url: "https://user@shop.example/" }],
    ["a password in the address", { ...GET, url: "https://:pass@shop.example/" }],
    ["a fragment", { ...GET, url: `${SITE}/#chipper-1` }],
    ["another scheme", { ...GET, url: "file:///etc/passwd" }],
    ["a relative address", { ...GET, url: "/api" }],
    ["another method", { ...GET, method: "TRACE" }],
    ["a method in lower case", { ...GET, method: "get" }],
    ["an unknown key", { ...GET, mode: "no-cors" }],
    ["not an object", null],
    ["a header twice", { ...GET, headers: { "X-A": "1", "x-a": "2" } }],
    ["a line break in a header", { ...GET, headers: { "x-a": "1\r\ncookie: b" } }],
    ["a header with spaces around it", { ...GET, headers: { "x-a": " 1" } }],
    ["a header no browser can send", { ...GET, headers: { "x-a": "€" } }],
    ["a parameter as authorization", { ...GET, headers: { authorization: "" }, holes: [{ at: "/headers/authorization", param: "x", type: "string" }] }],
    ["the cookies as a reference", { ...GET, headers: { "x-a": "" }, holes: [{ at: "/headers/x-a", value: { ref: "header", name: "Cookie" } }] }],
    ["a hole for the content type", { ...POST, headers: { "content-type": "" }, holes: [{ at: "/headers/content-type", param: "x", type: "string" }] }],
    ["JSON told as a form", { ...json({}), headers: { "content-type": "application/x-www-form-urlencoded" } }],
    ["a text told as another type", { ...POST, headers: { "content-type": "application/json" }, body: { type: "text", contentType: "text/plain", text: "{}" } }],
    ["a hole over a value", { ...json({ a: "SECRET" }), holes: [{ at: "/body/a", value: meta }] }],
    ["a hole over an object", { ...json({ a: {} }), holes: [{ at: "/body/a", value: meta }] }],
    ["a hole at no place", { ...json({ a: "" }), holes: [{ at: "/body/b", value: meta }] }],
    ["a hole on what is inherited", { ...json({ a: "" }), holes: [{ at: "/body/toString", value: meta }] }],
    ["a hole at an index written otherwise", { ...json([""]), holes: [{ at: "/body/00", value: meta }] }],
    ["a hole with a broken escape", { ...json({ "~2": "" }), holes: [{ at: "/body/~2", value: meta }] }],
    ["a hole for the method", { ...POST, holes: [{ at: "/method", param: "x", type: "string" }] }],
    ["two holes at one place", { ...json({ a: "" }), holes: [{ at: "/body/a", value: meta }, { at: "/body/a", param: "x", type: "string" }] }],
    ["an unknown reference", { ...json({ a: "" }), holes: [{ at: "/body/a", value: { ref: "file", name: "x" } }] }],
    ["a parameter with a bad name", { ...json({ a: "" }), holes: [{ at: "/body/a", param: "a b", type: "string" }] }],
    ["a key named __proto__", json(JSON.parse('{"__proto__":{"a":1}}'))],
    ["a value JSON has not", json({ a: undefined })],
    ["an infinite number", json(Infinity)],
    ["half a character", json("\ud800")],
    ["a form field that is not text", { ...POST, body: { type: "form", fields: [["a", 1]] } }],
    ["a long address", { ...GET, url: `${SITE}/?a=${"a".repeat(8192)}` }],
    ["an address long once encoded", { ...GET, url: `${SITE}/?a=${"é".repeat(3000)}` }],
    ["51 headers", { ...GET, headers: Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`x-${String(index)}`, ""])) }],
    ["51 holes", { ...json(Array(51).fill("")), holes: Array.from({ length: 51 }, (_, index) => ({ at: `/body/${String(index)}`, param: "x", type: "string" })) }],
    ["a big body", json("é".repeat(MAX_BODY_BYTES / 2))],
    ["a deep body", json(nested(21))],
  ])("refuses %s", (_name, raw) => {
    refusal(raw);
  });

  it("accepts what is just at the limits", () => {
    parseRequest(json(nested(20)));
    parseRequest(json("a".repeat(MAX_BODY_BYTES - 2)));
  });

  it("never quotes the data", () => {
    const secret = "S3CRET";
    for (const raw of [
      { ...GET, [secret]: 1 },
      { ...GET, method: secret },
      { ...GET, url: secret },
      { ...GET, headers: { authorization: secret } },
      { ...GET, headers: { [`${secret} `]: secret } },
      { ...json({ [secret]: secret }), holes: [{ at: `/body/${secret}`, value: meta }] },
    ]) {
      expect(refusal(raw)).not.toContain(secret);
    }
  });

  it('a body key named "ref" stays data', () => {
    const spec = parseRequest(json({ a: { ref: "meta", name: "csrf-token" } }));
    expect(spec.holes).toEqual([]);
    expect(fieldsOf(spec).filter(({ at }) => at.startsWith("/body"))).toEqual([
      { at: "/body/a/ref", label: "a.ref", value: "meta" },
      { at: "/body/a/name", label: "a.name", value: "csrf-token" },
    ]);
  });
});

describe("fillRequest", () => {
  const param = (at: string, type = "string"): object => ({ at, param: "x", type });
  const inAddress = parseRequest({ ...GET, url: `${SITE}/orders//lines?&a=1%20+2&b&c=`, holes: [param("/path/1"), param("/query/1")] });

  it("a parameter with /?&# is encoded and never changes host or path length", () => {
    const { url, holes } = fillRequest(inAddress, { x: "//evil.example\\@a/?&#=+% é" });
    const encoded = encodeURIComponent("//evil.example\\@a/?&#=+% é");
    expect(url).toBe(`${SITE}/orders/${encoded}/lines?&a=1%20+2&b=${encoded}&c=`);
    expect(new URL(url).pathname.split("/")).toHaveLength(4);
    expect([...new URL(url).searchParams]).toHaveLength(3);
    expect(holes).toEqual([]);
  });

  it.each([".", "..", "%2e%2E", ".%2e", "../admin", "%2e%2e%2fadmin", "%252e%252e%252fadmin", "a%5C..", "..;/admin", "a/../b", "a\\..", "", "\ud800"])("%j is refused as a path value", (x) => {
    expect(() => fillRequest(inAddress, { x })).toThrow(RequestError);
  });

  it("fills the body with a value of the type told, and leaves the references", () => {
    const spec = parseRequest({ ...json({ n: null, b: "", s: "", t: "" }), holes: [param("/body/n", "number"), { at: "/body/b", param: "y", type: "boolean" }, { at: "/body/s", param: "z", type: "string" }, { at: "/body/t", value: meta }] });
    const filled = fillRequest(spec, { x: "-1.50", y: "true", z: "12" });
    expect(filled.body).toEqual({ type: "json", value: { n: -1.5, b: true, s: "12", t: "" } });
    expect(filled.holes).toEqual([{ at: "/body/t", value: meta }]);
    expect(spec.body).toEqual({ type: "json", value: { n: null, b: "", s: "", t: "" } });
  });

  it("fills a form, a text and a header", () => {
    const form = parseRequest({ ...POST, body: { type: "form", fields: [["a", ""], ["a", "2"]] }, holes: [param("/body/0")] });
    expect(fillRequest(form, { x: "&b=1" }).body).toEqual({ type: "form", fields: [["a", "&b=1"], ["a", "2"]] });
    const text = parseRequest({ ...POST, body: { type: "text", contentType: "text/plain", text: "" }, holes: [param("/body")] });
    expect(fillRequest(text, { x: "hi" }).body).toEqual({ type: "text", contentType: "text/plain", text: "hi" });
    const header = parseRequest({ ...GET, headers: { "x-a": "" }, holes: [param("/headers/x-a")] });
    expect(fillRequest(header, { x: "hi" }).headers).toEqual({ "x-a": "hi" });
    expect(() => fillRequest(header, { x: "a\r\ncookie: b" })).toThrow(RequestError);
  });

  it.each(["12a", "", " 1", "0x10", "1e3", "NaN", "Infinity", "01", "12345678901234567890", "0.12345678901234567890"])("%j is refused for a number", (x) => {
    const spec = parseRequest({ ...json({ n: null }), holes: [param("/body/n", "number")] });
    expect(() => fillRequest(spec, { x })).toThrow(RequestError);
  });

  it("refuses another word for a boolean, a missing value, and what makes the request too big", () => {
    const spec = parseRequest({ ...json({ b: null }), holes: [param("/body/b", "boolean")] });
    expect(() => fillRequest(spec, { x: "yes" })).toThrow(RequestError);
    expect(() => fillRequest(spec, {})).toThrow(RequestError);
    const inherited = parseRequest({ ...json({ b: null }), holes: [{ at: "/body/b", param: "constructor", type: "string" }] });
    expect(() => fillRequest(inherited, {})).toThrow(RequestError);
    expect(() => fillRequest(inAddress, { x: "a".repeat(9000) })).toThrow(RequestError);
  });
});

describe("a search is not an operation", () => {
  const hole = (at: string): object[] => [{ at, param: "x", type: "string" }];
  const form = (name: string): object => ({ ...POST, body: { type: "form", fields: [[name, ""]] }, holes: hole("/body/0") });
  it.each([
    ["query in JSON", { ...json({ query: "", page: 1 }), holes: hole("/body/query") }],
    ["query, null, in JSON", { ...json({ query: null }), holes: hole("/body/query") }],
    ["query in the address", { ...GET, url: `${SITE}/search?query=`, holes: hole("/query/0") }],
    ["query in a form", form("query")],
    ["operationName in a form", form("operationName")],
    ["extensions in a form", form("extensions")],
  ])("%s takes a parameter, but not an operation", (name, raw) => {
    const spec = parseRequest(raw);
    const filled = fillRequest(spec, { x: "l'été, red shoes?" });
    expect(operationOf(filled)).toBeNull();
    if (name.startsWith("query")) {
      expect(() => fillRequest(spec, { x: "mutation { pay }" })).toThrow(RequestError);
      expect(() => fillRequest(spec, { x: "{ a" })).toThrow(RequestError);
    }
  });
  it("a hash as extensions is refused", () => {
    expect(() => fillRequest(parseRequest(form("extensions")), { x: '{"persistedQuery":{}}' })).toThrow(RequestError);
  });
});

describe("fieldsOf", () => {
  it("tells every part of the request, empty ones included", () => {
    const spec = parseRequest({
      ...json({ a: { "b/c": 1 }, list: [], none: {}, t: "" }),
      url: `${SITE}/api/caf%C3%A9?q=a+b`,
      headers: { "x-csrf-token": "" },
      holes: [{ at: "/headers/x-csrf-token", value: meta }, { at: "/body/t", value: { ref: "cookie", name: "t" } }],
    });
    expect(fieldsOf(spec)).toEqual([
      { at: "/path/0", label: "path", value: "api" },
      { at: "/path/1", label: "path", value: "café" },
      { at: "/query/0", label: "q", value: "a b" },
      { at: "/headers/x-csrf-token", label: "x-csrf-token", value: meta },
      { at: "/body/a/b~1c", label: "a.b/c", value: 1 },
      { at: "/body/list", label: "list", value: [] },
      { at: "/body/none", label: "none", value: {} },
      { at: "/body/t", label: "t", value: { ref: "cookie", name: "t" } },
    ]);
  });

  it("tells a form by its names and a text by its type", () => {
    const body = (raw: object): unknown => fieldsOf(parseRequest({ ...POST, body: raw })).slice(2);
    expect(body({ type: "form", fields: [["a", "1"], ["a", "2"]] })).toEqual([
      { at: "/body/0", label: "a", value: "1" },
      { at: "/body/1", label: "a", value: "2" },
    ]);
    expect(body({ type: "text", contentType: "text/csv", text: "a,b" })).toEqual([{ at: "/body", label: "body (text/csv)", value: "a,b" }]);
  });
});

describe("fingerprint", () => {
  const base = { ...json({ a: "1", b: { c: 1, d: null }, t: "" }), url: `${SITE}/api?x=1&y=2`, headers: { "x-a": "1", "x-b": "2" }, holes: [{ at: "/body/t", value: meta }] };
  const print = (raw: unknown, variable?: string[]): string => fingerprint(parseRequest(raw), variable);
  const body = (value: unknown): object => ({ ...base, body: { type: "json", value } });

  it("the fingerprint ignores key order and nothing else", () => {
    expect(print(base)).toMatch(/^[0-9a-f]{64}$/u);
    expect(print({ ...body({ t: "", b: { d: null, c: 1 }, a: "1" }), headers: { "x-b": "2", "x-a": "1" } })).toBe(print(base));
    const others = [
      { ...base, method: "PUT" },
      { ...base, url: `${SITE}/api?y=2&x=1` },
      { ...base, url: `${SITE}/api?x=1&y=3` },
      { ...base, url: `${SITE}/api/?x=1&y=2` },
      { ...base, url: "https://other.example/api?x=1&y=2" },
      { ...base, headers: { "x-a": "1" } },
      { ...base, headers: { "x-a": "1", "x-b": "3" } },
      { ...base, holes: [] },
      { ...base, holes: [{ at: "/body/t", value: { ref: "cookie", name: "csrf-token" } }] },
      { ...base, holes: [{ at: "/body/t", value: { ref: "meta", name: "other" } }] },
      { ...base, holes: [{ at: "/body/t", param: "x", type: "string" }] },
      { ...base, holes: [{ at: "/body/t", param: "x", type: "number" }] },
      body({ a: 1, b: { c: 1, d: null }, t: "" }),
      body({ a: "1", b: { c: 1 }, t: "" }),
      body({ a: "1", b: { c: 1, d: null }, t: "", e: 1 }),
    ].map((raw) => print(raw));
    expect(new Set([print(base), ...others]).size).toBe(others.length + 1);
    expect(print(json([1, 2]))).not.toBe(print(json([2, 1])));
  });

  it("the type of the body counts", () => {
    const kinds = [
      json("a"),
      { ...POST, body: { type: "text", contentType: "text/plain", text: "a" } },
      { ...POST, body: { type: "text", contentType: "text/csv", text: "a" } },
      { ...POST, body: { type: "form", fields: [["a", ""]] } },
      POST,
    ];
    expect(new Set(kinds.map((raw) => print(raw))).size).toBe(kinds.length);
  });

  it("a variable field may change value, not type", () => {
    const variable = ["/body/a", "/query/1"];
    const approved = print(base, variable);
    expect(approved).not.toBe(print(base));
    expect(print({ ...body({ a: "9", b: { c: 1, d: null }, t: "" }), url: `${SITE}/api?x=1&y=zz` }, variable)).toBe(approved);
    for (const a of [9, true, null, {}, ["1"], undefined]) {
      const value = { b: { c: 1, d: null }, t: "", ...(a === undefined ? {} : { a }) };
      expect(print(body(value), variable)).not.toBe(approved);
    }
    expect(print({ ...base, url: `${SITE}/api?x=1&z=2` }, variable)).not.toBe(approved);
    expect(print(base, ["/query/1", "/body/a", "/body/a"])).toBe(approved);
  });

  it("the method and the GraphQL operation never vary", () => {
    const pairs: [string, (value: string) => unknown][] = [
      ["/body/_method", (value) => json({ _method: value })],
      ["/body/0", (value) => ({ ...POST, body: { type: "form", fields: [["_method", value]] } })],
      ["/body/0", (value) => ({ ...POST, body: { type: "form", fields: [["query", `{${value}}`]] } })],
      ["/body/query", (value) => json({ query: `{${value}}` })],
      ["/body/Query", (value) => json({ Query: value, variables: {} })],
      ["/body/operationName", (value) => json({ query: "{ a }", operationName: value })],
      ["/body/extensions/hash", (value) => json({ extensions: { hash: value } })],
      ["/body/0/query", (value) => json([{ query: value }])],
      ["/query/0", (value) => ({ ...GET, url: `${SITE}/api?query={a}&operationName=x`.replace("{a}", value === "a" ? "{a}" : "{b}") })],
    ];
    for (const [at, make] of pairs) {
      expect(print(make("a"), [at])).not.toBe(print(make("b"), [at]));
    }
    const search = (words: string): string => print({ ...GET, url: `${SITE}/search?query=${words}` }, ["/query/0"]);
    expect(search("shoes")).toBe(search("hats"));
    expect(search("shoes")).not.toBe(search("mutation{a}"));
    const body = (words: string): string => print(json({ query: words }), ["/body/query"]);
    expect(body("shoes")).toBe(body("hats"));
    expect(body("mutation{b}")).not.toBe(body("{a}"));
    expect(body("mutation{b}")).not.toBe(body("shoes"));
    const inside = (words: string): string => print(json({ query: { match: words }, variables: { a: words } }), ["/body/query/match", "/body/variables/a"]);
    expect(inside("shoes")).toBe(inside("hats"));
  });

  it("only a value of the query or the body is ever variable", () => {
    for (const at of ["/path/0", "/headers/x-a", "/body/t", "/body/b", "/body/none", "/method", ""]) {
      expect(print(base, [at])).toBe(print(base));
    }
  });
});

describe("operationOf", () => {
  const read = (query: Json, rest: object = {}): ReturnType<typeof operationOf> => operationOf(parseRequest(json({ query, ...rest })));

  it('a mutation after a comment and a string holding "query" is a mutation', () => {
    expect(read('# query { a }\n mutation Pay($a: In = {b: "query Q {"}) @d(x: """ } \\""" query { """) { pay(note: "query { \\" }") }')).toEqual({ type: "mutation", name: "Pay" });
  });

  it.each<[string, object, unknown]>([
    ["{ a }", {}, { type: "query", name: null }],
    ["query { a { b } }", {}, { type: "query", name: null }],
    ["\ufeffsubscription S { a }", {}, { type: "subscription", name: "S" }],
    ["fragment F on query { a } mutation M { ...F }", {}, { type: "mutation", name: "M" }],
    ['"""About""" query query { a(n: [1, -2.5e3]) }', {}, { type: "query", name: "query" }],
    ["query A { a } mutation B { b }", { operationName: "B" }, { type: "mutation", name: "B" }],
    ["query A { a } mutation B { b }", {}, "opaque"],
    ["query A { a }", { operationName: "B" }, "opaque"],
    ["query A { a }", { operationName: 1 }, "opaque"],
    ["query A { a }", { operationName: null }, { type: "query", name: "A" }],
    ["query A { a } mutation A { b }", { operationName: "A" }, "opaque"],
    ["query A { a }", { doc_id: "12" }, "opaque"],
    ["query A { a }", { Query: "mutation B { b }" }, "opaque"],
    ["query A { a", {}, "opaque"],
    ["query A { a } }", {}, "opaque"],
    ["query A { a ) }", {}, "opaque"],
    ["query A mutation { a }", {}, "opaque"],
    ['query A { a(b: "x) }', {}, "opaque"],
    ['query A { a(b: """x\\""") }', {}, "opaque"],
    ["query A { a ? }", {}, "opaque"],
    ["fragment F on T { a }", {}, "opaque"],
    ["type T { a: Int }", {}, "opaque"],
    ["shoes", {}, null],
    ["", {}, null],
    ["shoes", { variables: {} }, "opaque"],
    ["shoes", { operationName: "A" }, "opaque"],
  ])("reads %j with %j", (query, rest, expected) => {
    expect(read(query, rest)).toEqual(expected);
  });

  it("an array body is a batch, a persisted hash alone is opaque", () => {
    expect(operationOf(parseRequest(json([{ query: "{ a }" }])))).toBe("batch");
    expect(operationOf(parseRequest(json({ operationName: "A", extensions: { persistedQuery: { sha256Hash: "ab" } } })))).toBe("opaque");
    expect(operationOf(parseRequest(json({ doc_id: "12", variables: {} })))).toBe("opaque");
  });

  it("reads the address, a form and a text too", () => {
    const M = "mutation M { a }";
    const found = { type: "mutation", name: "M" };
    const url = `${SITE}/api?query=${encodeURIComponent(M)}`;
    expect(operationOf(parseRequest({ ...GET, url }))).toEqual(found);
    expect(operationOf(parseRequest({ ...POST, body: { type: "form", fields: [["query", M]] } }))).toEqual(found);
    expect(operationOf(parseRequest({ ...POST, body: { type: "text", contentType: "application/graphql", text: M } }))).toEqual(found);
    expect(operationOf(parseRequest({ ...POST, body: { type: "text", contentType: "text/plain", text: JSON.stringify({ query: M }) } }))).toEqual(found);
    // Some servers read the address first.
    expect(operationOf(parseRequest({ ...json({ query: "{ a }" }), url }))).toBe("opaque");
    expect(operationOf(parseRequest({ ...json({ query: M }), url: `${SITE}/api?operationName=M` }))).toEqual(found);
    expect(operationOf(parseRequest({ ...json({ query: M, operationName: "M" }), url: `${SITE}/api?operationName=N` }))).toBe("opaque");
  });

  it("reads a text body as its type tells, and is opaque when it cannot", () => {
    const read = (contentType: string, text: string): unknown => operationOf(parseRequest({ ...POST, body: { type: "text", contentType, text } }));
    expect(read("application/x-www-form-urlencoded; charset=UTF-8", "a=1&query=mutation+M+%7B+a+%7D")).toEqual({ type: "mutation", name: "M" });
    expect(read("application/x-www-form-urlencoded", "a=1")).toBeNull();
    expect(read("multipart/form-data; boundary=x", "--x")).toBe("opaque");
    expect(read("application/json", "{a")).toBe("opaque");
    expect(read("application/vnd.api+json", "a")).toBe("opaque");
    expect(read("text/plain", ' {"query": ')).toBe("opaque");
    expect(read("text/csv", "a,b")).toBeNull();
    expect(read("application/graphql", "shoes")).toBe("opaque");
  });

  it("is null for what is not GraphQL, and opaque when a hole hides it", () => {
    expect(operationOf(parseRequest(GET))).toBeNull();
    expect(operationOf(parseRequest(json({ name: "x" })))).toBeNull();
    expect(operationOf(parseRequest({ ...GET, url: `${SITE}/search?query=red+shoes` }))).toBeNull();
    expect(operationOf(parseRequest(json({ query: { match: {} } })))).toBeNull();
    expect(operationOf(parseRequest({ ...json({ id: 1 }), url: `${SITE}/graphql` }))).toBe("opaque");
    const hidden = (value: Json, at: string): RequestSpec => parseRequest({ ...json(value), holes: [{ at, value: { ref: "meta", name: "x" } }] });
    expect(operationOf(hidden({ query: "" }, "/body/query"))).toBe("opaque");
    expect(operationOf(hidden({ query: "{ a }", operationName: "" }, "/body/operationName"))).toBe("opaque");
    expect(operationOf(hidden("", "/body"))).toBe("opaque");
  });
});

it("reads a long hostile text in a short time", () => {
  const start = performance.now();
  for (const piece of ["a", '"', '"a', '"""a', "\\", "{", "#", "-1", "@a", "fragment "]) {
    for (const before of ["", "query Q ", '{ a(b: "', '{ a(b: """']) {
      operationOf(parseRequest(json({ query: before + piece.repeat(20_000 / piece.length) })));
    }
  }
  expect(performance.now() - start).toBeLessThan(5000);
});

describe("extract", () => {
  const answer: Json = { data: { orders: [{ id: 7, none: null }] } };
  it.each<[string, unknown]>([
    ["data.orders.0.id", 7],
    ["data.orders.0.none", null],
    ["data.orders", [{ id: 7, none: null }]],
    ["data.orders.1", undefined],
    ["data.orders.00", undefined],
    ["data.orders.length", undefined],
    ["data.orders.0.id.x", undefined],
    ["constructor.name", undefined],
    ["__proto__", undefined],
    ["", undefined],
  ])("%j", (path, expected) => {
    expect(extract(answer, path)).toEqual(expected);
  });
});

describe("isSignInAddress", () => {
  it.each([
    "/login", "/users/sign_in", "/Account/Login?ReturnUrl=%2F", "/wp-login.php", "/signin/", "/log-in", "/session/new", "/#/login", "/oauth/authorize", "/ServiceLogin", "/sso/start",
  ])("%s", (path) => {
    expect(isSignInAddress(`${SITE}${path}`)).toBe(true);
  });
  it("knows the hosts for it", () => {
    expect(isSignInAddress("https://login.example.com/x")).toBe(true);
  });
  it.each([`${SITE}/`, `${SITE}/orders?next=/login`, `${SITE}/blog/how-to-login-faster`, `${SITE}/authors`, `${SITE}/plugin`, "https://logins.example/", "login"])("not %s", (url) => {
    expect(isSignInAddress(url)).toBe(false);
  });
});

describe("resolveRequest", () => {
  const spec = parseRequest({ ...POST, headers: { "x-t": "" }, body: { type: "form", fields: [["a", "1"], ["t", ""]] }, holes: [{ at: "/headers/x-t", value: meta }, { at: "/body/1", value: meta }] });

  it("puts the values in, and tells the type of the body", () => {
    expect(resolveRequest(spec, new Map([["/headers/x-t", "v1"], ["/body/1", "v&2"]]))).toEqual({
      method: "POST", url: POST.url, headers: { "x-t": "v1", "content-type": "application/x-www-form-urlencoded" }, body: "a=1&t=v%262",
    });
    expect(resolveRequest(parseRequest(json({ a: 1 })), new Map())).toMatchObject({ headers: { "content-type": "application/json" }, body: '{"a":1}' });
  });

  it("fails without a value, or with one that would make another header, and never quotes it", () => {
    expect(() => resolveRequest(spec, new Map([["/headers/x-t", "v1"]]))).toThrow(RequestError);
    const bad = new Map([["/headers/x-t", "secret-1\r\nx: y"], ["/body/1", "b"]]);
    expect(() => resolveRequest(spec, bad)).toThrow(RequestError);
    expect(() => resolveRequest(spec, bad)).not.toThrow(/secret-1/u);
  });

  it("names the field of a form", () => {
    expect(sentPlace(spec, "/body/1")).toBe("/body/t");
    expect(sentPlace(spec, "/headers/x-t")).toBe("/headers/x-t");
    expect(sentPlace(parseRequest(json({ list: ["a"] })), "/body/list/0")).toBe("/body/list/0");
  });
});

describe("a value made a parameter", () => {
  const spec = parseRequest({ ...POST, url: `${SITE}/a/7/b?from=blue+shoes&x=1`, headers: { "x-lang": "fr", "x-t": "" }, body: { type: "json", value: { n: 12, on: true, s: "é", none: null, list: [] } }, holes: [{ at: "/headers/x-t", value: meta }] });

  it.each([
    ["/query/0", "blue shoes", "string"], ["/path/1", "7", "string"], ["/headers/x-lang", "fr", "string"],
    ["/body/n", "12", "number"], ["/body/on", "true", "boolean"], ["/body/s", "é", "string"],
  ])("%s keeps its type, and its default gives back what was recorded", (at, value, type) => {
    const made = withParam(spec, at, "p");
    expect(made.value).toBe(value);
    expect(made.spec.holes).toContainEqual({ at, param: "p", type });
    expect(fieldsOf(fillRequest(made.spec, { p: made.value }))).toEqual(fieldsOf(spec));
  });

  it("one after the other", () => {
    const { spec: once } = withParam(spec, "/path/1", "id");
    const { spec: twice } = withParam(once, "/query/0", "from");
    expect(fieldsOf(fillRequest(twice, { id: "7", from: "blue shoes" }))).toEqual(fieldsOf(spec));
    expect(() => withParam(twice, "/query/0", "again")).toThrow(RequestError);
  });

  it.each(["/headers/x-t", "/body/none", "/body/list", "/body", "/query/9", "/method", "nothing", "/headers/content-type"])("not %s", (at) => {
    expect(() => withParam(spec, at, "p")).toThrow(RequestError);
  });

  it("not a number that would be sent as another one", () => {
    expect(() => withParam(parseRequest(json({ n: 1234567890123456 })), "/body/n", "p")).toThrow(RequestError);
  });

  it("the address says where the parameters are", () => {
    const made = withParam(withParam(spec, "/path/1", "id").spec, "/query/1", "x").spec;
    expect(addressParts(made)).toEqual([
      { text: `${SITE}/a/`, isParam: false }, { text: "id", isParam: true }, { text: "/b?from=blue+shoes&x=", isParam: false }, { text: "x", isParam: true },
    ]);
    expect(addressParts(spec)).toEqual([{ text: spec.url, isParam: false }]);
  });
});

describe("what an answer is", () => {
  it.each([
    ["application/json", "{}", "json"], ["application/json; charset=utf-8", "7", "json"], ["text/html", '{"a":1}', "json"], ["", "[1]", "json"],
    ["text/html; charset=utf-8", "<p>Hi</p>", "html"], ["application/xhtml+xml", "x", "html"], ["text/plain", " \n<!DOCTYPE html><p>", "html"], ["", "<html lang=fr>", "html"],
    ["text/html", "7", "html"], ["text/plain", "7", "text"], ["application/x-ndjson", "{}\n{}", "text"], ["text/plain", "a <html>", "text"], ["application/json", "", "text"],
  ] as const)("%s %s: %s", (contentType, text, type) => {
    expect(answerTypeOf(contentType, text)).toBe(type);
  });

  it("asks for a password", () => {
    expect(asksPassword("<input name=p TYPE='password'>")).toBe(true);
    expect(asksPassword("<input type=text> password")).toBe(false);
  });

  it("holds the errors of GraphQL, only when the request is GraphQL", () => {
    const query = parseRequest({ method: "GET", url: `${SITE}/graphql?query=%7Ba%7D` });
    const plain = parseRequest({ method: "GET", url: `${SITE}/list` });
    const errors = { data: null, errors: [{ message: "no" }] };
    expect(hasGraphqlErrors(query, errors)).toBe(true);
    expect(hasGraphqlErrors(query, [{ data: {} }, errors])).toBe(true);
    for (const json of [{ data: { errors: [1] } }, { errors: [] }, { errors: null }, null, undefined]) {
      expect(hasGraphqlErrors(query, json)).toBe(false);
    }
    expect(hasGraphqlErrors(plain, errors)).toBe(false);
  });
});
