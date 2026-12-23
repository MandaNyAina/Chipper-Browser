import { describe, expect, it } from "vitest";
import { entryVersion, escapeTemplate, fill, LibraryError, parseEntry, parseRunResult, readNames, type Entry, type LibraryStep } from "./library";

const target = { role: "button", name: "Date range", within: ["Analytics"], frame: "https://admin.example.com" };

const entry: Entry = {
  version: 1,
  name: "Sales report",
  kind: "action",
  description: "Reads the sales",
  params: [{ name: "period", default: "30 days" }, { name: "order" }],
  needsUser: false,
  steps: [
    { do: "open", url: "https://admin.example.com/sales?range={period}" },
    { do: "back" },
    { do: "scroll", direction: "down" },
    { do: "click", target: { ...target, row: "{order}" }, sensitive: true },
    { do: "click", target: { ...target, row: "{order}", column: "Order" } },
    { do: "type", target, text: "{period}" },
    { do: "select", target, value: "{period}" },
    { do: "press", target: null, key: "Enter" },
    { do: "press", target, key: "Tab" },
    { do: "read", target: null, as: "page" },
    { do: "read", target, as: "sales" },
    { do: "expect", text: "Sales for {period}" },
  ],
};

const withStep = (step: unknown): unknown => ({ ...entry, steps: [step] });

describe("parseEntry", () => {
  it("returns a copy of a well formed entry", () => {
    const parsed = parseEntry(JSON.parse(JSON.stringify(entry)));
    expect(parsed).toStrictEqual(entry);
    expect(parseEntry(entry).steps).not.toBe(entry.steps);
  });

  it.each([
    ["not an object", []],
    ["an unknown version", { ...entry, version: 3 }],
    ["a missing version", { ...entry, version: undefined }],
    ["an unknown field", { ...entry, approvals: [] }],
    ["an unknown kind", { ...entry, kind: "macro" }],
    ["an empty name", { ...entry, name: " " }],
    ["a long name", { ...entry, name: "a".repeat(201) }],
    ["a bad parameter name", { ...entry, params: [{ name: "a b" }] }],
    ["a parameter named __proto__", { ...entry, params: [{ name: "__proto__" }] }],
    ["two parameters named alike", { ...entry, params: [{ name: "a" }, { name: "a" }] }],
    ["more than 200 steps", { ...entry, steps: Array.from({ length: 201 }, () => ({ do: "back" })) }],
    ["an unknown step", withStep({ do: "eval", code: "1" })],
    ["an unknown field in a step", withStep({ do: "back", url: "https://a.example/" })],
    ["an unknown field in a target", withStep({ do: "click", target: { ...target, ref: "e1" } })],
    ["a missing target", withStep({ do: "click", target: null })],
    ["a column without a row", withStep({ do: "click", target: { ...target, column: "Order" } })],
    ["a blank column", withStep({ do: "click", target: { ...target, row: "1", column: " " } })],
    ["a nameless target", withStep({ do: "click", target: { ...target, name: "" } })],
    ["a frame that is not an origin", withStep({ do: "click", target: { ...target, frame: "https://a.example/path" } })],
    ["a file frame", withStep({ do: "click", target: { ...target, frame: "file://" } })],
    ["sensitive set to false", withStep({ do: "click", target, sensitive: false })],
    ["a key that is not allowed", withStep({ do: "press", target: null, key: "F12" })],
    ["a read into __proto__", withStep({ do: "read", target: null, as: "__proto__" })],
    ["a file url", withStep({ do: "open", url: "file:///etc/passwd" })],
    ["a javascript url", withStep({ do: "open", url: "javascript:alert(1)" })],
    ["a url with a user", withStep({ do: "open", url: "https://me:pw@a.example/" })],
    ["a url with a newline", withStep({ do: "open", url: "https://a.exa\nmple/" })],
    ["a url without a host", withStep({ do: "open", url: "https:////{period}/" })],
  ])("refuses %s", (_, raw) => {
    expect(() => parseEntry(raw)).toThrow(LibraryError);
  });

  it.each([
    { do: "open", url: "https://example.com/{x}" },
    { do: "type", target, text: "{x}" },
    { do: "select", target, value: "{x}" },
    { do: "expect", text: "{x}" },
    { do: "click", target: { ...target, row: "{x}" } },
    { do: "read", target: { ...target, row: "{x}" }, as: "a" },
    { do: "expect", text: "{{{x}}}" },
  ])("refuses a placeholder that is not a parameter (%j)", (step) => {
    expect(() => parseEntry(withStep(step))).toThrow(LibraryError);
  });

  it("takes doubled braces as text, not as a parameter", () => {
    expect(() => parseEntry(withStep({ do: "type", target, text: "Hello {{name}} {} {a b}" }))).not.toThrow();
  });

  it.each([
    "https://{host}/",
    "https://shop.{host}.com/",
    "https://example.com{path}",
    "https://example.com:{port}/",
    "https://{user}@example.com/",
    "{scheme}://example.com/",
    "https://example.com\\{path}",
  ])("a placeholder in the host is refused: %s", (url) => {
    expect(() => parseEntry(withStep({ do: "open", url }))).toThrow(LibraryError);
  });
});

describe("fill", () => {
  const open: LibraryStep = { do: "open", url: "https://example.com/{a}?q={a}#{a}" };

  it.each(["evil.com/#", "@evil.com", "//evil.com", "\\\\evil.com", "a\nb&c=d?"])(
    "never changes the host of a url (%j)",
    (value) => {
      const filled = fill(open, { a: value });
      const encoded = encodeURIComponent(value);
      expect(filled).toEqual({ do: "open", url: `https://example.com/${encoded}?q=${encoded}#${encoded}` });
    },
  );

  it("passes text as it is elsewhere, once", () => {
    const values = { period: "$& {order}/?", order: "42" };
    expect(fill({ do: "type", target, text: "p={period}" }, values)).toEqual({ do: "type", target, text: "p=$& {order}/?" });
    expect(fill({ do: "select", target, value: "{order}" }, values)).toEqual({ do: "select", target, value: "42" });
    expect(fill({ do: "expect", text: "#{order} {}" }, values)).toEqual({ do: "expect", text: "#42 {}" });
  });

  it("fills the row of a target and leaves its name alone", () => {
    const step: LibraryStep = { do: "click", target: { ...target, name: "{order}", row: "Order {order}" } };
    expect(fill(step, { order: "7" })).toEqual({ do: "click", target: { ...target, name: "{order}", row: "Order 7" } });
  });

  it.each([{ do: "open", url: "https://a.example/{x}" }, { do: "expect", text: "{constructor}" }] as const)(
    "throws when a value is missing (%j)",
    (step) => {
      expect(() => fill(step, {})).toThrow(LibraryError);
    },
  );

  it("throws on a value that cannot be encoded", () => {
    expect(() => fill(open, { a: "\ud800" })).toThrow(LibraryError);
  });
});

describe("templates", () => {
  const open = (url: string): LibraryStep => ({ do: "open", url });

  it.each([
    ["https://a.example/x/{x}/y", ".."],
    ["https://a.example/x/{x}/y", "."],
    ["https://a.example/x/.{x}/y", "."],
    ["https://a.example/x/%2E{x}", "."],
    ["https://a.example/x/%2e{x}?q=1", ""],
    ["https://a.example/x\\{x}\\y", ".."],
    ["https://a.example/x/{x}{x}#f", "."],
  ])("refuses a value that changes the path of %s (%j)", (url, x) => {
    expect(() => fill(open(url), { x })).toThrow(LibraryError);
  });

  it("lets dots through elsewhere", () => {
    expect(fill(open("https://a.example/a/../{x}?q={x}"), { x: "..." })).toEqual(open("https://a.example/a/../...?q=..."));
    expect(fill(open("https://a.example/?q={x}#/{x}"), { x: ".." })).toEqual(open("https://a.example/?q=..#/.."));
  });

  it.each(["", " \n"])("refuses a blank expected text or row (%j)", (x) => {
    expect(() => fill({ do: "expect", text: "{x}" }, { x })).toThrow(LibraryError);
    expect(() => fill({ do: "click", target: { ...target, row: " {x} " } }, { x })).toThrow(LibraryError);
    expect(fill({ do: "type", target, text: "{x}" }, { x })).toEqual({ do: "type", target, text: x });
  });

  it.each(["{name}", "Hi {{name}}!", "{% if a %}{}{", "}}{{", "{{{x}}}", "plain"])("gives back the escaped text %j", (literal) => {
    const text = escapeTemplate(literal);
    const values = { name: "no", x: "no" };
    expect(() => parseEntry(withStep({ do: "type", target, text }))).not.toThrow();
    expect(fill({ do: "type", target, text }, values)).toEqual({ do: "type", target, text: literal });
    expect(fill({ do: "expect", text }, values)).toEqual({ do: "expect", text: literal });
  });

  it("unescapes braces in every templated field", () => {
    const braces = escapeTemplate("{x}");
    expect(fill({ do: "select", target: { ...target, row: braces }, value: braces }, {})).toEqual({
      do: "select",
      target: { ...target, row: "{x}" },
      value: "{x}",
    });
    expect(fill(open(`https://a.example/${braces}?q=${braces}`), {})).toEqual(open("https://a.example/{x}?q={x}"));
    expect(fill({ do: "expect", text: "{{{x}}}" }, { x: "1" })).toEqual({ do: "expect", text: "{1}" });
  });
});

describe("version 2", () => {
  const API = "https://admin.example.com/api/orders";
  const spec = { method: "GET", url: `${API}?from=`, headers: { "x-csrf-token": "" }, body: null, holes: [
    { at: "/query/0", param: "period", type: "string" }, { at: "/headers/x-csrf-token", value: { ref: "meta", name: "csrf-token" } },
  ] } as const;
  const request = { do: "request", request: spec, answer: "json", extract: [{ path: "orders", as: "orders" }], stream: { endMarker: "[DONE]", timeoutMs: 90_000 } } as const;
  const plain = { ...request, request: { ...spec, url: API, holes: [], headers: {} }, stream: undefined };
  const v2 = (...steps: unknown[]): unknown => JSON.parse(JSON.stringify({ ...entry, version: 2, steps })) as unknown;
  const uses = (name: string): unknown => ({ ...plain, extract: [], request: { ...plain.request, headers: { "x-id": "" }, holes: [{ at: "/headers/x-id", value: { ref: "answer", name } }] } });

  it("is only for a request or a read that waits: anything else is still version 1", () => {
    expect(entryVersion(entry.steps)).toBe(1);
    expect(entryVersion([request])).toBe(2);
    expect(entryVersion([{ do: "read", target: null, as: "a", settled: true }])).toBe(2);
    expect(parseEntry(entry).version).toBe(1);
  });

  it("gives back a request and a read that waits, as a copy", () => {
    const steps = [request, { do: "read", target, as: "chat", settled: true }];
    expect(parseEntry(v2(...steps))).toStrictEqual({ ...entry, version: 2, steps });
  });

  it.each([
    ["a request in version 1", { ...(v2(request) as object), version: 1 }],
    ["a read that waits in version 1", { ...(v2({ do: "read", target: null, as: "a", settled: true }) as object), version: 1 }],
    ["a request in a test", { ...(v2(request) as object), kind: "test" }],
    ["two extracts under one name", v2({ ...plain, extract: [{ path: "a", as: "x" }, { path: "b", as: "x" }] })],
    ["an extract named like a read", v2(request, { do: "read", target: null, as: "orders" })],
    ["two reads under one name", v2({ do: "read", target: null, as: "a", settled: true }, { do: "read", target: null, as: "a" })],
    ["an answer no step extracts", v2(uses("id"))],
    ["an answer that only a later step extracts", v2(uses("orders"), request)],
    ["an answer that is only read on the page", v2({ do: "read", target: null, as: "id" }, uses("id"))],
    ["a parameter that is not declared", v2({ ...request, request: { ...spec, holes: [{ at: "/query/0", param: "other", type: "string" }] } })],
    ["settled set to false", v2({ do: "read", target: null, as: "a", settled: false })],
    ["an extract of a text", v2({ ...plain, answer: "text" })],
    ["an extract of a page", v2({ ...plain, answer: "html" })],
    ["an unknown type of answer", v2({ ...plain, answer: "xml" })],
    ["an extract into __proto__", v2({ ...plain, extract: [{ path: "a", as: "__proto__" }] })],
    ["too many extracts", v2({ ...plain, extract: Array.from({ length: 21 }, (_, index) => ({ path: "a", as: String(index) })) })],
    ["an empty path", v2({ ...plain, extract: [{ path: "", as: "a" }] })],
    ["a wait without end", v2({ ...plain, stream: { endMarker: null, timeoutMs: 300_001 } })],
    ["no wait at all", v2({ ...plain, stream: { endMarker: null, timeoutMs: 0 } })],
    ["an empty marker", v2({ ...plain, stream: { endMarker: "", timeoutMs: 1000 } })],
    ["an unknown field of a request", v2({ ...plain, approved: true })],
    ["an unknown field inside a request", v2({ ...plain, request: { ...plain.request, approved: true } })],
    ["a secret header written out", v2({ ...plain, request: { ...plain.request, headers: { authorization: "Bearer abcdef" } } })],
    ["a reference in an address", v2({ ...plain, request: { ...spec, holes: [{ at: "/query/0", value: { ref: "meta", name: "csrf-token" } }] } })],
    ["a file address", v2({ ...plain, request: { ...plain.request, url: "file:///etc/passwd" } })],
  ])("refuses %s", (_, raw) => {
    expect(() => parseEntry(raw)).toThrow(LibraryError);
  });

  it("an answer that an earlier step extracts can be sent", () => {
    expect(() => parseEntry(v2(request, uses("orders")))).not.toThrow();
  });

  it("fills a request, and never tells the value it refuses", () => {
    expect(fill(request, { period: "a&b=c" })).toMatchObject({ request: { url: `${API}?from=a%26b%3Dc`, holes: [{ at: "/headers/x-csrf-token" }] } });
    expect(() => fill(request, {})).toThrow("No value for `period`.");
    const inPath: LibraryStep = { ...request, request: { ...spec, url: "https://admin.example.com/orders/", headers: {}, holes: [{ at: "/path/1", param: "id", type: "string" }] } };
    expect(fill(inPath, { id: "7" })).toMatchObject({ request: { url: "https://admin.example.com/orders/7" } });
    for (const id of ["..", "", "secret/../x"]) {
      expect(() => fill(inPath, { id }), id).toThrow(LibraryError);
      expect(() => fill(inPath, { id }), id).not.toThrow(/secret/u);
    }
  });

  it("an answer read whole is called `answer`, or as no other", () => {
    const whole: LibraryStep = { ...request, extract: [] };
    expect(readNames([whole, request, whole, { do: "read", target: null, as: "answer (2)" }, { do: "back" }])).toEqual([["answer"], ["orders"], ["answer (3)"], ["answer (2)"], []]);
  });

  it("a run can end as partial", () => {
    const result = { status: "partial", step: 2, reads: { a: "b" }, at: "2026-12-23T10:00:00.000Z" };
    expect(parseRunResult(result)).toEqual(result);
  });
});

it("an answer can be a page", () => {
  const request = { do: "request", request: { method: "GET", url: "https://a.example/part", headers: {}, body: null, holes: [] }, answer: "html", extract: [] };
  expect(parseEntry({ ...entry, kind: "action", version: 2, params: [], steps: [request] }).steps).toEqual([request]);
});
