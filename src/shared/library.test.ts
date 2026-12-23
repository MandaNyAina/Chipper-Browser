import { describe, expect, it } from "vitest";
import { escapeTemplate, fill, LibraryError, parseEntry, type Entry, type LibraryStep } from "./library";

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
    ["an unknown version", { ...entry, version: 2 }],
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
